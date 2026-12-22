import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  bus,
  connect,
  fixed,
  observeShared,
  onResize,
  pollAgain,
  pollModuleFunction,
  request,
  sleep,
  startPolling,
} from "./outside";

// Each component leaks (or doesn't) in one way. playwright/attribution.spec.ts
// says what the runtime must report for each.

// ── Held in memory: the callback uses the component ─────────────────────────

export function LeakInterval() {
  const [n, setN] = useState(0);
  useEffect(() => {
    setInterval(() => setN((x) => x + 1), 1000);
  }, []);
  return <p>{n}</p>;
}

function useTick() {
  const [n, setN] = useState(0);
  useEffect(() => {
    setInterval(() => setN((x) => x + 1), 1000);
  }, []);
  return n;
}
function useClock() {
  return useTick();
}
export function LeakInNestedHook() {
  return <p>{useClock()}</p>;
}

export function LeakListener() {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    window.addEventListener("resize", () => setWidth(window.innerWidth));
  }, []);
  return <p>{width}</p>;
}

export function LeakFrameLoop() {
  const [n, setN] = useState(0);
  useEffect(() => {
    const loop = () => {
      setN((x) => x + 1);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }, []);
  return <p>{n}</p>;
}

export function LeakPromise() {
  const [data, setData] = useState("");
  useEffect(() => {
    request().then(setData).then(() => setData("done"));
  }, []);
  return <p>{data}</p>;
}

/** Stuck in an `await`: no callback anywhere, only the suspended function. */
export function LeakAwait() {
  const [data, setData] = useState("");
  useEffect(() => {
    (async () => {
      const value = await request();
      setData(value);
    })();
  }, []);
  return <p>{data}</p>;
}

/** Registers only after an `await`, where a patched `then` can't help. */
export function LeakAfterAwait() {
  const [n, setN] = useState(0);
  useEffect(() => {
    const start = async () => {
      await sleep(5);
      try {
        await Promise.reject(new Error("expected"));
      } catch {
        setInterval(() => setN((x) => x + 1), 1000);
      }
    };
    start();
  }, []);
  return <p>{n}</p>;
}

export function LeakInLibrary() {
  const [n, setN] = useState(0);
  useEffect(() => {
    connect(() => setN((x) => x + 1));
    bus.dispatchEvent(new Event("open"));
  }, []);
  return <p>{n}</p>;
}

export function LeakFromClick() {
  const [n, setN] = useState(0);
  const start = useCallback(() => {
    setInterval(() => setN((x) => x + 1), 1000);
  }, []);
  return (
    <button data-testid="start" onClick={start}>
      {n}
    </button>
  );
}

/** Renders nothing: a component because it calls hooks, not for any JSX. */
export function LeakRendersNothing() {
  const [, setKey] = useState("");
  useEffect(() => {
    document.addEventListener("keydown", (e) => setKey(e.key));
  }, []);
  return null;
}

export function LeakObserver() {
  const [size, setSize] = useState(0);
  useEffect(() => {
    new ResizeObserver((entries) => setSize(entries.length)).observe(document.body);
  }, []);
  return <p>{size}</p>;
}

/** Registers the caller's callback as it is: that holds the caller, not the hook. */
function useHotkey(onPress: () => void) {
  useEffect(() => {
    document.addEventListener("keydown", onPress);
    return () => {
      if (fixed.has("hotkey")) document.removeEventListener("keydown", onPress);
    };
  }, []);
}

/** Three leaks, in two places. Each would hold the component by itself. */
export function LeakSeveral() {
  const [n, setN] = useState(0);
  const bump = () => setN((x) => x + 1);
  useEffect(() => {
    const id = setInterval(() => bump(), 1000);
    return () => {
      if (fixed.has("interval")) clearInterval(id);
    };
  }, []);
  useEffect(() => {
    const onResize = () => bump();
    window.addEventListener("resize", onResize);
    return () => {
      if (fixed.has("resize")) window.removeEventListener("resize", onResize);
    };
  }, []);
  useHotkey(() => bump());
  return <p>{n}</p>;
}

/** Two leaks, but only the listener holds the component: see startPolling(). */
export function LeakBesidePolling() {
  const [n, setN] = useState(0);
  useEffect(() => {
    startPolling(1);
    const onResize = () => setN((x) => x + 1);
    window.addEventListener("resize", onResize);
    return () => {
      if (fixed.has("resize")) window.removeEventListener("resize", onResize);
    };
  }, []);
  return <p>{n}</p>;
}

// ── Freed, but still running: the callback uses nothing of the component ────

export function OrphanModuleFunction() {
  useEffect(() => {
    setInterval(pollModuleFunction, 20);
  }, []);
  return null;
}

export function OrphanHelper({ id = 1 }: { id?: number }) {
  useEffect(() => {
    startPolling(id);
  }, [id]);
  return null;
}

export function OrphanTimeoutChain() {
  useEffect(() => {
    pollAgain();
  }, []);
  return null;
}

export function OrphanListener() {
  useEffect(() => {
    // Bound, or the browser would see the same listener on every mount.
    window.addEventListener("resize", onResize.bind(null));
  }, []);
  return null;
}

// ── Nothing to report ───────────────────────────────────────────────────────

/** Registrations of every kind but one (below), each undone in its own way. */
export function CleansUp() {
  const [n, setN] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => observeShared(ref.current!), []);
  useEffect(() => {
    const bump = () => setN((x) => x + 1);
    const interval = setInterval(bump, 1000);
    const timeout = setTimeout(bump, 60_000);
    const frame = requestAnimationFrame(function loop() {});
    const abort = new AbortController();
    window.addEventListener("resize", bump);
    window.addEventListener("scroll", bump, { signal: abort.signal });
    document.addEventListener("cleans-up", bump, { once: true, capture: true });
    document.dispatchEvent(new Event("cleans-up"));
    const mutations = new MutationObserver(bump);
    mutations.observe(document.body, { childList: true });
    return () => {
      clearInterval(interval);
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", bump);
      abort.abort();
      mutations.disconnect();
    };
  }, []);
  return <div ref={ref}>{n}</div>;
}

/**
 * On its own because Chromium sometimes keeps the callback, and so the
 * component, although the observer was disconnected. Attribution or not, it is
 * then reported; the spec checks that nothing is blamed.
 */
export function CleansUpResizeObserver() {
  const [n, setN] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(() => setN((x) => x + 1));
    observer.observe(document.body);
    return () => observer.disconnect();
  }, []);
  return <p>{n}</p>;
}

/**
 * Never undone, and needn't be: it all sits on the component's own element.
 * (No ResizeObserver, for the same reason.)
 */
export function OwnElementOnly() {
  const ref = useRef<HTMLDivElement>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    const element = ref.current!;
    element.addEventListener("pointerdown", () => setN((x) => x + 1));
    new IntersectionObserver(() => {}).observe(element);
    new MutationObserver(() => {}).observe(element, { childList: true });
    Promise.resolve().then(() => setN(1));
    Promise.reject(new Error("expected")).then(() => setN(2)).catch(() => {});
  }, []);
  return <div ref={ref}>{n}</div>;
}
