// `react-memory-leak-detector/runtime` in development: leak detection with
// attribution. Bundlers pick this file through the package's "development"
// export condition.
//
// The order matters: attribution has to be registered when the runtime
// installs itself.

import "./attribution.js";
import "./runtime.js";
