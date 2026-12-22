import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import heapMarkers from "react-memory-leak-detector/vite";

// Matrix knobs, set by the orchestrator (e2e/run.mjs) / docker / CI:
//   PLUGIN_REACT = "v5" | "v6"        which @vitejs/plugin-react (npm aliases)
//   HEAP_ENGINE  = "oxc" | "babel"    forced engine ("" / unset = auto-detect)
//   COMPILER     = "1"                run babel-plugin-react-compiler. Only via
//                                     plugin-react v5's `babel` option (v6
//                                     dropped it); our transform runs first.
//   BUILD        = "1"                test a production build: the detector's
//                                     `production` option is on, and Playwright
//                                     serves `vite build` output with
//                                     `vite preview` (minified, React's
//                                     production build) instead of `vite`.
//                  "attribution"      the same, with attribution too.
const require = createRequire(import.meta.url);
const alias = process.env.PLUGIN_REACT === "v5" ? "plugin-react-v5" : "plugin-react-v6";
const reactMod = require(alias);
const react = reactMod.default ?? reactMod;
const engine = process.env.HEAP_ENGINE || undefined;
if (process.env.COMPILER && process.env.PLUGIN_REACT !== "v5") {
  throw new Error("COMPILER=1 needs PLUGIN_REACT=v5 (v6 has no `babel` option)");
}
const reactOptions = process.env.COMPILER
  ? { babel: { plugins: [["babel-plugin-react-compiler", {}]] } }
  : undefined;

// React 17 has no `react-dom/client`, so the entries' `./mount` import goes to
// the legacy-root twin there. Decided by the React actually installed (run.mjs
// swaps it per combo), not by an env var that could disagree with it.
const reactMajor = Number(require("react/package.json").version.split(".")[0]);
const mountAlias =
  reactMajor < 18
    ? [{ find: /^\.\/mount$/, replacement: fileURLToPath(new URL("./src/mount-legacy.tsx", import.meta.url)) }]
    : [];

export default defineConfig({
  plugins: [
    // MUST precede react(): both are enforce:"pre", so with plugin-react v5
    // (which compiles JSX in its own transform) order decides whether markers
    // see the JSX. This is the correct order; the plugin also warns if it isn't.
    // warnCooldownMs: a runtime option the specs don't depend on, so they can
    // check it reaches the runtime, once (playwright/leak.spec.ts).
    heapMarkers({
      engine,
      production: process.env.BUILD === "attribution" ? { attribution: true } : Boolean(process.env.BUILD),
      warnCooldownMs: 31_000,
    }),
    react(reactOptions),
  ],
  resolve: { alias: mountAlias },
  server: {
    port: Number(process.env.PORT) || 5173,
    strictPort: true,
  },
  preview: {
    port: Number(process.env.PORT) || 5173,
    strictPort: true,
  },
  build: {
    // Every page the specs load; `vite build` alone builds only index.html.
    rolldownOptions: {
      input: ["index.html", "late.html", "defaults.html", "attribution.html"].map((page) =>
        fileURLToPath(new URL(page, import.meta.url)),
      ),
      output: {
        // Stands for library code, so it gets a chunk of its own, like a library
        // would. In the components' chunk, the minifier can inline a helper into
        // the only component that calls it. What the helper creates then really
        // does hold that component, and the leak specs rightly fail.
        codeSplitting: {
          groups: [{ name: "outside", test: /[\\/]attribution[\\/]outside\.ts$/ }],
        },
      },
    },
  },
});
