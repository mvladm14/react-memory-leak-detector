import { useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Table, UNITS_PER_ROW } from "./Table";

// Benchmark API, driven by ../run.mjs. Every operation is one synchronous
// commit (flushSync), timed with performance.now(). The Probe checks that
// React also ran the passive effects inside the timed region.

declare global {
  interface Window {
    bench?: Record<string, unknown>;
    __heapTracker?: { sweep(): void; report(): unknown[] };
    __heapTrackerOptions?: Record<string, unknown>;
  }
}

let effects = 0;
function Probe() {
  useEffect(() => {
    effects += 1;
    return () => {
      effects += 1;
    };
  }, []);
  return null;
}

const root = createRoot(document.getElementById("root")!);
let tick = 0;

/** Time one synchronous commit, and check its passive effects ran in it. */
function timed(render: () => void, expectEffect: boolean): number {
  const before = effects;
  const t0 = performance.now();
  flushSync(render);
  const ms = performance.now() - t0;
  if (expectEffect && effects === before) {
    throw new Error("passive effects were not flushed inside the timed commit");
  }
  return ms;
}

const mount = (rows: number) =>
  timed(() => root.render(<><Probe /><Table rows={rows} tick={tick} /></>), true);
const update = (rows: number) =>
  timed(() => root.render(<><Probe /><Table rows={rows} tick={++tick} /></>), false);
const unmount = () => timed(() => root.render(null), true);

window.bench = {
  unitsPerRow: UNITS_PER_ROW,
  /** With `sampleRate: 0`, the runtime loads and leaves this page out. */
  async loadRuntime(sampleRate = 1) {
    // As the README's production setup: no console output; no background
    // sweeps during the timed operations (their cost is measured by sweep()).
    window.__heapTrackerOptions = { logging: false, sweepIntervalMs: 1e9, sampleRate };
    await import("react-memory-leak-detector/runtime");
    return !!window.__heapTracker === (sampleRate === 1);
  },
  mount,
  update,
  unmount,
  /** Mount `rows`, unmount, `cycles` times (route changes). Total ms. */
  churn(rows: number, cycles: number) {
    let ms = 0;
    for (let i = 0; i < cycles; i++) ms += mount(rows) + unmount();
    return ms;
  },
  /** One sweep of the runtime (it runs every sweepIntervalMs, 2 s by default). */
  sweep() {
    const t0 = performance.now();
    window.__heapTracker!.sweep();
    return performance.now() - t0;
  },
  tracked() {
    return window.__heapTracker ? window.__heapTracker.report().length : 0;
  },
};
