// `react-memory-leak-detector/runtime` in development: leak detection with
// attribution. Bundlers pick this file through the package's "development"
// export condition. Production builds without the Vite plugin or the Next.js
// wrapper can import it as `react-memory-leak-detector/runtime-with-attribution`.
//
// The order matters: attribution has to be registered when the runtime
// installs itself.

import "./attribution.js";
import "./runtime.js";
