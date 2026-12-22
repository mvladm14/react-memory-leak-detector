import { useEffect, useState } from "react";

// The fixed counterpart to NullLeakComponent.
export function NullFixedComponent(): null {
  const [, setCount] = useState(0);
  useEffect(() => {
    // Test-owned, so the leak can't bleed across tests (see leak-harness.ts).
    const bus = (
      globalThis as typeof globalThis & { __HEAP_EVENT_TARGET__?: EventTarget }
    ).__HEAP_EVENT_TARGET__;
    const onKeyDown = () => setCount((n) => n + 1);
    bus?.addEventListener("keydown", onKeyDown);

    // ✅ THE FIX
    return () => bus?.removeEventListener("keydown", onKeyDown);
  }, []);

  return null;
}
