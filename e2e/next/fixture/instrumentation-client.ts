// README: with Next 15.3+, load the runtime here, with a plain import: it runs
// in the browser before hydration, so what the first screen registers is seen.
// withHeapMarkers() replaces it with an empty module in production builds that
// didn't opt in. Next 14 ignores this file; see app/components/HeapRuntime.tsx.
import "react-memory-leak-detector/runtime";
