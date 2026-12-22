// `react-memory-leak-detector/runtime` outside development: leak detection
// without attribution (see extension.ts).
//
// The Vite plugin and the Next.js wrapper replace this module with an empty
// one in production builds that didn't opt in with `production: true`, so a
// plain `import` at the top of the app ships nothing. The file name is matched
// by lib/runtime-options.js and must not change.

import "./runtime.js";
