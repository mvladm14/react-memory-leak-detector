import { useEffect, useState } from "react";

// A component that renders nothing: it exists for its effects (shortcuts,
// analytics, a socket). With no JSX in it, it is a component because it calls
// hooks.
export function NullLeakComponent(): null {
  const [, setCount] = useState(0);
  useEffect(() => {
    // Test-owned, so the leak can't bleed across tests (see leak-harness.ts).
    const bus = (
      globalThis as typeof globalThis & { __HEAP_EVENT_TARGET__?: EventTarget }
    ).__HEAP_EVENT_TARGET__;
    bus?.addEventListener("keydown", () => setCount((n) => n + 1));

    // ❌ THE LEAK: no cleanup. See NullFixedComponent.
  }, []);

  return null;
}
