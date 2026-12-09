"use client";
// README fallback for App Router apps on Next < 15.3 (no instrumentation-client).
// The production combos load it in production too (README: Production).
if (process.env.NODE_ENV === "development" || process.env.NEXT_PUBLIC_HEAP_PRODUCTION)
  import("react-memory-leak-detector/runtime");

export default function HeapRuntime() {
  return null;
}
