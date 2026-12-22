// `react-memory-leak-detector/runtime` outside development: leak detection
// without attribution (see extension.ts).
//
// In production builds, the Vite plugin and the Next.js wrapper replace this
// module (lib/runtime-options.js): with an empty one if the app didn't opt in with
// `production`, so a plain `import` at the top of the app ships nothing, and with
// what heap-markers-runtime-with-attribution.ts does if it opted in to that too.
// They match the file name, which must not change.

import "./runtime.js";
