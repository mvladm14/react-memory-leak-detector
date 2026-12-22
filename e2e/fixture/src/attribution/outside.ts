// Code that isn't React and isn't instrumented: what a library, a store or a
// helper module is to the app. It never mentions a component, yet what it
// registers belongs to the component that called it.

/** Counts the runs of every callback, so a spec can see what still runs. */
export const runs: Record<string, number> = {};
export const tick = (name: string): void => {
  runs[name] = (runs[name] ?? 0) + 1;
};

/**
 * The cleanups a scenario with several leaks does have, by name: none, until a
 * spec adds them, the way a developer fixes one leak after the other.
 */
export const fixed = new Set<string>();

/** Stands in for a socket: something long-lived that emits events. */
export const bus = new EventTarget();

/** Promises that never settle, held the way the browser holds a request. */
export const inflight = new Set<unknown>();
export function request(): Promise<string> {
  return new Promise((resolve) => {
    inflight.add(resolve);
  });
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function pollModuleFunction(): void {
  tick("OrphanModuleFunction");
}

export function startPolling(id: number): void {
  setInterval(() => tick(`OrphanHelper`) ?? id, 20);
}

/** A poller that waits for each round to finish before it plans the next. */
export function pollAgain(): void {
  setTimeout(() => {
    tick("OrphanTimeoutChain");
    pollAgain();
  }, 20);
}

export function onResize(): void {
  tick("OrphanListener");
}

/** A library that starts its heartbeat once connected: two callbacks deep. */
export function connect(onBeat: () => void): void {
  bus.addEventListener("open", () => {
    setInterval(onBeat, 1000);
  });
}

// One observer shared by every component, as intersection-observer libraries do.
let shared: IntersectionObserver | undefined;
export function observeShared(element: Element): () => void {
  shared ??= new IntersectionObserver(() => {});
  shared.observe(element);
  return () => shared!.unobserve(element);
}
