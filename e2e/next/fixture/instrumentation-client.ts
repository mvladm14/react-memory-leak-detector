// README: with Next 15.3+, load the runtime here. It runs in the browser
// before hydration. Next 14 ignores this file; see app/components/HeapRuntime.tsx.
// The production combos load it in production too (README: Production).
if (process.env.NODE_ENV === "development" || process.env.NEXT_PUBLIC_HEAP_PRODUCTION)
  import("react-memory-leak-detector/runtime");
