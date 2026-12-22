import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import heapMarkers from "react-memory-leak-detector/vite";

// One production build per variant (BENCH_BUILD), served under /<variant>/:
//   baseline         no detector
//   full             heapMarkers({ production: true }): components and hooks
//   attribution      the same with production: { attribution: true }
//   components-only  trackHooks: false
//   no-effect        markers only, no unmount effect (excludeUnmountTracking
//                    on every name): shows what the useEffect costs
const BUILDS = {
  baseline: null,
  full: {},
  attribution: { production: { attribution: true } },
  "components-only": { trackHooks: false },
  "no-effect": { excludeUnmountTracking: [/./] },
};
const build = process.env.BENCH_BUILD || "baseline";
if (!(build in BUILDS)) throw new Error(`unknown BENCH_BUILD ${build}`);
const options = BUILDS[build];

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: `/${build}/`,
  // APP_EFFECTS=1: the app's own components have effects too (src/Table.tsx).
  define: { __APP_EFFECTS__: JSON.stringify(process.env.APP_EFFECTS === "1") },
  plugins: [
    ...(options ? [heapMarkers({ production: true, silent: true, ...options })] : []),
    react(),
  ],
  build: { outDir: `dist/${build}`, emptyOutDir: true },
  logLevel: "warn",
});
