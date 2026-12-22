/**
 * Runtime options passed to a build plugin (`logging`, `leakAgeMs`, …), and
 * how they reach the runtime in the browser.
 *
 * The Vite plugin and the Next.js wrapper replace the runtime's placeholder
 * module (`dist/heap-markers-plugin-options.js`) with
 * `export default { …options }`. The standalone Babel plugin never sees that
 * module, so it injects a block into each instrumented file instead.
 * `window.__heapTrackerOptions` and `configure()` override both (src/config.ts).
 */

const DEFAULTS = {
  logging: true,
  leakAgeMs: 10000,
  suspectThreshold: 1,
  sweepIntervalMs: 2000,
  warnCooldownMs: 30000,
};

/** Basename of the runtime's placeholder module. */
const OPTIONS_FILE = "heap-markers-plugin-options.js";

/** The runtime options that differ from the defaults, or null if none do. */
function runtimeOptionsOf(options = {}) {
  const out = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const value = options[key];
    if (value !== undefined && value !== fallback) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Whether a module id / path is the runtime's placeholder module, wherever the
 * package is installed. Tolerates Windows separators and Vite's `?v=` query.
 */
function isOptionsModule(id) {
  const file = String(id).split("?", 1)[0].replace(/\\/g, "/");
  return file.endsWith(`/dist/${OPTIONS_FILE}`);
}

/**
 * What `react-memory-leak-detector/runtime` resolves to in a production build
 * (package.json "exports").
 */
const RUNTIME_FILE = "heap-markers-runtime.js";

/**
 * Whether a module is the runtime's entry, in either condition: a production
 * build made with NODE_ENV=development resolves the development one.
 */
function isRuntimeModule(id) {
  const file = String(id).split("?", 1)[0].replace(/\\/g, "/");
  return /\/dist\/heap-markers-runtime(-development)?\.js$/.test(file);
}

/**
 * Replaces the runtime in production builds that didn't opt in, so the app can
 * import it with a plain `import`, before everything else, and ship nothing.
 */
const EMPTY_MODULE = "export {};\n";

/** The placeholder module's replacement. */
function optionsModuleSource(runtimeOptions) {
  return `export default ${JSON.stringify(runtimeOptions)};\n`;
}

module.exports = {
  DEFAULTS,
  OPTIONS_FILE,
  RUNTIME_FILE,
  EMPTY_MODULE,
  runtimeOptionsOf,
  isOptionsModule,
  isRuntimeModule,
  optionsModuleSource,
};
