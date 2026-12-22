/**
 * Vite plugin: react-memory-leak-detector
 *
 * First-class Vite integration. Rather than wiring the Babel plugin through
 * `@vitejs/plugin-react`'s `babel` option (which v6+ removed when it switched
 * to Oxc), this runs the heap-markers transform itself in an `enforce: "pre"`
 * `transform` hook. That makes it independent of the React plugin's
 * transformer, so it works with:
 *
 *   - @vitejs/plugin-react v5 (Babel)
 *   - @vitejs/plugin-react v6+ (Oxc — dropped the `babel` option)
 *   - @vitejs/plugin-react-swc
 *   - no React plugin at all
 *
 * Two engines produce identical markers:
 *   - "oxc"   — parses with `oxc-parser` and splices with `magic-string`. No
 *               `@babel/core`, no reprint, native TS/JSX/decorator parsing.
 *   - "babel" — runs the heap-markers Babel plugin via `@babel/core`. Needs
 *               `parserPlugins` opt-ins for non-default syntax.
 *
 * Pass `engine: "oxc" | "babel"` to force one. When omitted, the plugin
 * auto-detects: it prefers the Oxc engine and falls back to Babel if
 * `oxc-parser` can't be loaded — checked at transform time, so an Oxc that is
 * missing or unusable on the current Node/platform degrades to Babel (with a
 * warning) instead of crashing. Both engines run at `enforce: "pre"`, seeing the
 * original JSX/TS source and re-emitting it untouched apart from the injected
 * markers — the React plugin does its normal transform afterward.
 *
 * Usage (dev-only by default: production builds get no markers, and an empty
 * module in place of the runtime; `production: true` instruments builds too):
 *
 *   import { defineConfig } from "vite";
 *   import react from "@vitejs/plugin-react";
 *   import heapMarkers from "react-memory-leak-detector/vite";
 *
 *   export default defineConfig({
 *     plugins: [heapMarkers({ leakAgeMs: 5000 }), react()],
 *   });
 *
 * Put heapMarkers() BEFORE react(): both run at `enforce: "pre"`, so Vite runs
 * them in array order, and @vitejs/plugin-react v5 compiles JSX in its own
 * transform — if it runs first, markers never see the JSX. A `configResolved`
 * check warns if the order is wrong.
 *
 * Options are the same as ./babel-plugin (leakAgeMs, excludeNames, trackHooks,
 * …) plus:
 *   engine        — "oxc" | "babel". Default: auto-detect (prefer Oxc).
 *   include       — RegExp of files to transform.   Default: /\.[cm]?[jt]sx?$/
 *   exclude       — RegExp of files to skip.         Default: none
 *   production    — Also instrument `vite build` output. The markers survive
 *                   minification. `true`, or an object: `attribution: true` for
 *                   attribution in builds too, and runtime options for builds
 *                   (`sampleRate`, `logging`, …). Default: false.
 *   attribution   — Record what registered each timer, listener, promise and
 *                   observer, in the dev server. Default: true
 *   apply         — Vite `apply` ("serve"|"build"|fn). Overrides `production`.
 *                   Default: none; the plugin itself tells dev from build.
 *   silent        — Suppress the one-line "using <engine> engine" banner.
 *                   Default: false.
 *   parserPlugins — Extra @babel/parser plugins (Babel engine only; the Oxc
 *                   engine parses TS/JSX/decorators natively and ignores it).
 */

const path = require("path");
const { createEngine } = require("./lib/engine");
const {
  isOptionsModule,
  isRuntimeModule,
  optionsModuleSource,
  productionOptionsOf,
  runtimeModuleSource,
  runtimeOptionsOf,
} = require("./lib/runtime-options");

const PACKAGE_NAME = "react-memory-leak-detector";
// What the runtime's import of its placeholder module resolves to. Virtual, so
// the browser revalidates it: the dev server marks node_modules files
// immutable, which would keep stale options until a hard refresh.
const VIRTUAL_OPTIONS = "\0react-memory-leak-detector:plugin-options";

// React transform plugins that may compile JSX away before our markers run.
const REACT_PLUGIN_NAMES = new Set([
  "vite:react-babel",
  "vite:react-swc",
  "vite:react-oxc",
]);

/**
 * Builds a `configResolved` hook that warns if a React plugin which compiles
 * JSX in its own `transform` hook is ordered *before* this plugin.
 *
 * We and the React plugin both run at `enforce: "pre"`, so within that phase
 * Vite runs plugins in array order. If `@vitejs/plugin-react` v5's
 * `vite:react-babel` (which compiles JSX in a `transform` hook) comes first, it
 * strips the JSX before our markers are injected, `containsJSX` fails, and
 * components are silently left uninstrumented. v6+ compiles JSX via Vite core
 * (its `vite:react-babel` has no `transform` hook), so ordering is harmless
 * there — we detect the difference by the presence of a `transform` hook and
 * stay quiet on v6.
 */
function makeOrderingGuard(pluginName, silent) {
  let warned = false;
  return function configResolved(config) {
    if (warned || silent) return;
    const plugins = (config && config.plugins) || [];
    const selfIndex = plugins.findIndex((p) => p && p.name === pluginName);
    if (selfIndex === -1) return;
    const offender = plugins.find(
      (p, i) =>
        i < selfIndex &&
        p &&
        REACT_PLUGIN_NAMES.has(p.name) &&
        p.transform,
    );
    if (!offender) return;
    warned = true;
    // eslint-disable-next-line no-console
    console.warn(
      `[react-memory-leak-detector] "${offender.name}" is configured before ` +
        `this plugin and compiles JSX in its own transform, so components will ` +
        `be left uninstrumented. Move heapMarkers() before react() in your ` +
        `Vite plugins array.`,
    );
  };
}

/** Attaches the plugin-ordering guard to a built plugin object. */
function withOrderingGuard(plugin, silent) {
  return { ...plugin, configResolved: makeOrderingGuard(plugin.name, silent) };
}

/**
 * Delivers the runtime options (logging, leakAgeMs, …) once, by replacing the
 * runtime's placeholder module with them (see ./lib/runtime-options.js).
 * `optionsFor(command)` may be null, for "serve", "build", or both.
 */
function withRuntimeOptions(plugin, optionsFor, currentCommand) {
  if (!optionsFor("serve") && !optionsFor("build")) return plugin;
  const source = () => {
    const options = optionsFor(currentCommand());
    return options && optionsModuleSource(options);
  };
  return {
    ...plugin,
    // Plugins never see inside pre-bundled dependencies: serve the runtime
    // unbundled so its import of the placeholder reaches `resolveId` below.
    config() {
      return optionsFor("serve") ? { optimizeDeps: { exclude: [PACKAGE_NAME] } } : undefined;
    },
    resolveId(id, importer) {
      if (importer && id.startsWith(".") && source()) {
        const file = path.resolve(path.dirname(importer.split("?", 1)[0]), id);
        if (isOptionsModule(file)) return VIRTUAL_OPTIONS;
      }
      return null;
    },
    load(id) {
      return id === VIRTUAL_OPTIONS ? source() : null;
    },
    // Fallback, if another plugin resolved the placeholder first.
    transform(code, id) {
      if (isOptionsModule(id) && source()) return { code: source(), map: null };
      return plugin.transform.call(this, code, id);
    },
  };
}

/**
 * What a build needs on top of the dev server: the runtime's entry is replaced by
 * what the app opted in to (`runtimeModuleSource`), and unless it did, or the
 * caller chose with `apply`, nothing is instrumented.
 */
function withBuild(plugin, { production, instrument, isBuild }) {
  return {
    ...plugin,
    transform(code, id) {
      if (isBuild() && isRuntimeModule(id)) {
        return { code: runtimeModuleSource(production), map: null };
      }
      if (isBuild() && !instrument) return null;
      return plugin.transform.call(this, code, id);
    },
  };
}

module.exports = function heapMarkersVite(options = {}) {
  const { production: productionOption, ...devOptions } = options;
  const production = productionOptionsOf(productionOption);
  let config = null;
  const command = () => (config === null ? "serve" : config.command);
  const isBuild = () => command() === "build";

  // Engine selection (explicit, or Oxc with a Babel fallback) lives in
  // ./lib/engine so the Next.js integration shares it.
  let plugin = createEngine({
    ...devOptions,
    // Wherever the runtime has it too: in development, and in builds that asked.
    attribution: () => {
      if (isBuild()) return Boolean(production && production.attribution);
      return options.attribution !== false && config !== null && !config.isProduction;
    },
  });
  plugin = withRuntimeOptions(
    plugin,
    (cmd) => runtimeOptionsOf(cmd === "build" ? { ...devOptions, ...production } : devOptions),
    command,
  );
  // A plugin without `apply` runs in dev and build. An explicit `apply` wins.
  if (options.apply === undefined) delete plugin.apply;
  const instrument = production !== null || options.apply !== undefined;
  // With `apply` alone, builds keep the runtime the app loads.
  if (production || options.apply === undefined) {
    plugin = withBuild(plugin, { production, instrument, isBuild });
  }

  plugin = withOrderingGuard(plugin, Boolean(options.silent));
  const { configResolved } = plugin;
  plugin.configResolved = (resolved) => {
    config = resolved;
    // Nothing is instrumented in such a build, in whatever order.
    if (instrument || !isBuild()) configResolved(resolved);
  };
  return plugin;
};

module.exports.default = module.exports;
