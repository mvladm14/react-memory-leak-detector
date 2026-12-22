// Attribution through the full pipeline, with real garbage collection: each
// engine instruments the fixtures, React renders them, a real GC runs. The
// fixtures are those of real-leak.gc.ts: every classic leak names its cause,
// every fix is still collected. The last is the one to watch: patches and
// ledger sit between a component and everything it registers, and must not
// hold it.

import "../src/heap-markers-runtime-with-attribution";

import React from "react";
import { render, cleanup } from "@testing-library/react";

import { ledgerSize } from "../src/ledger";
import { installHarness, teardownHarness } from "./leak-harness";
import { compileFixture } from "./compile-fixture";
import { oxcAvailable } from "./oxc-available";
import type { LeakEvent } from "../src/types";

const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
const tracker = () => window.__heapTracker!;

async function forceCollect(cycles = 5): Promise<void> {
  for (let i = 0; i < cycles; i++) {
    gc!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const LEAKS: Array<[string, Array<[string, string?]>]> = [
  ["TimerLeakComponent", [["setInterval"]]],
  ["TimeoutLeakComponent", [["setTimeout"]]],
  ["ListenerLeakComponent", [["addEventListener", '"ping" on EventTarget']]],
  ["RafLeakComponent", [["requestAnimationFrame"]]],
  ["PromiseLeakComponent", [["promise"]]],
  ["NullLeakComponent", [["addEventListener", '"keydown" on EventTarget']]],
  // Held by an array of the app's own: nothing to blame, and nothing is.
  ["ClosureLeakComponent", []],
];
const COLLECTED = [
  "CleanComponent",
  "TimerFixedComponent",
  "TimeoutFixedComponent",
  "ListenerFixedComponent",
  "RafFixedComponent",
  "PromiseFixedComponent",
  "NullFixedComponent",
];

// Each engine, each side of the React Compiler, once. What the engines emit is
// the same (attribution-transform.test.js).
const PIPELINES: Array<[string, { engine?: "oxc" | "babel"; reactCompiler?: boolean }]> = [
  ["engine pre-pass", { engine: oxcAvailable ? "oxc" : "babel" }],
  ["engine pre-pass + React Compiler", { engine: "babel", reactCompiler: true }],
  ["same Babel pass as the presets", {}],
];

beforeEach(() => {
  installHarness();
  tracker().configure({
    leakAgeMs: 0,
    suspectThreshold: 1,
    warnCooldownMs: 0,
    sweepIntervalMs: 1_000_000_000,
    logging: false,
  });
});

afterEach(() => {
  cleanup();
  teardownHarness();
});

describe.each(PIPELINES)(`attribution (%s, React ${React.version})`, (_label, pipeline) => {
  const components = new Map<string, React.ComponentType>();
  beforeAll(async () => {
    for (const name of [...LEAKS.map(([n]) => n), ...COLLECTED]) {
      const { exports, compilerProblems, code } = await compileFixture(`${name}.tsx`, {
        ...pipeline,
        pluginOptions: { attribution: true },
      });
      expect(compilerProblems).toEqual([]);
      expect(code).toContain("function __heap_owner()");
      if (pipeline.reactCompiler) expect(code).toMatch(/compiler-runtime/);
      components.set(name, exports[name]);
    }
  }, 60_000);

  test("leaks name their cause; fixed components are collected and leave nothing in the ledger", async () => {
    const names = [...LEAKS.map(([name]) => name), ...COLLECTED];
    const row = (name: string) => tracker().report().find((r) => r.component === name);
    for (let i = 0; i < 12 && names.some(row); i++) await forceCollect();
    expect(names.filter(row)).toEqual([]); // nothing left of the last pipeline

    const events: LeakEvent[] = [];
    const unsubscribe = tracker().subscribe((e) => events.push(e));
    // In a scope of its own, so nothing here retains the tree.
    (() => {
      render(
        React.createElement(
          React.Fragment,
          null,
          ...names.map((name) => React.createElement(components.get(name)!, { key: name })),
        ),
      ).unmount();
      cleanup();
      // React 17 keeps an unmounted root until its next commit (README).
      render(React.createElement("div")).unmount();
      cleanup();
    })();
    const settled = () =>
      !COLLECTED.some(row) && LEAKS.every(([name]) => row(name)?.stale === 1);
    await forceCollect();
    for (let i = 0; i < 12 && !settled(); i++) await forceCollect();
    tracker().sweep();
    unsubscribe();

    for (const [name, kinds] of LEAKS) {
      const leak = events.filter((e) => e.component === name).pop();
      expect([name, leak?.retainers]).toEqual([
        name,
        kinds.map(([kind, detail]) => ({
          owner: name,
          kind,
          ...(detail ? { detail } : null),
          count: 1,
        })),
      ]);
    }
    for (const name of COLLECTED) {
      expect(row(name)).toBeUndefined();
      expect(events.filter((e) => e.component === name)).toEqual([]);
      expect(tracker().registrations().filter((r) => r.owner === name)).toEqual([]);
    }
  }, 60_000);
});

test("a registration whose callback uses nothing of its owner doesn't hold it", async () => {
  const callback = () => {};
  const refs: Array<WeakRef<object>> = [];
  const controller = new AbortController();
  const bus = new EventTarget();
  (() => {
    const marker = { [Symbol.toStringTag]: "Card$Heap" };
    refs.push(new WeakRef(marker));
    tracker().track(marker, "Card");
    tracker().owner!.run(marker, () => {
      window.setInterval(callback, 1e6);
      window.requestAnimationFrame(callback);
      bus.addEventListener("x", callback);
      bus.addEventListener("y", callback, { signal: controller.signal });
      new Promise(() => {}).then(callback);
      new MutationObserver(callback).observe(document.body, { childList: true });
    });
    const frame = tracker().owner!.enter(marker);
    tracker().owner!.pause(frame, new Promise(() => {}));
  })();
  await forceCollect(8);
  expect(refs[0].deref()).toBeUndefined();
});

test("a component that stays mounted doesn't collect entries for what is gone", async () => {
  const before = ledgerSize();
  const marker = { [Symbol.toStringTag]: "Dashboard$Heap" };
  tracker().track(marker, "Dashboard");
  tracker().markMounted(marker);
  tracker().owner!.run(marker, () => {
    for (let i = 0; i < 50; i++) {
      // A request that fails, with a handler for success only: the handler
      // never runs. And a listener on an element that is thrown away.
      Promise.reject(new Error("expected")).then(() => {}).catch(() => {});
      document.createElement("div").addEventListener("click", () => {});
    }
  });
  expect(ledgerSize()).toBeGreaterThanOrEqual(before + 100);
  for (let i = 0; i < 12 && ledgerSize() > before; i++) {
    await forceCollect();
    tracker().sweep();
  }
  expect(ledgerSize()).toBeLessThanOrEqual(before);
  tracker().markUnmounted(marker);
});

// Sweeps are what drops such entries, and they pause while the tab is hidden.
test("nor without any sweep, as in a hidden tab", async () => {
  const marker = { [Symbol.toStringTag]: "Background$Heap" };
  tracker().track(marker, "Background");
  tracker().markMounted(marker);
  let most = 0;
  for (let round = 0; round < 8; round++) {
    tracker().owner!.run(marker, () => {
      for (let i = 0; i < 1000; i++) {
        Promise.reject(new Error("expected")).then(() => {}).catch(() => {});
      }
    });
    await forceCollect(2);
    most = Math.max(most, ledgerSize());
  }
  // 8000 without it. (Two entries per request, half of which end by themselves.)
  expect(most).toBeLessThan(5000);
  tracker().markUnmounted(marker);
});

test("a long-lived signal doesn't hold the callbacks of elements that are gone", async () => {
  const controller = new AbortController();
  const refs: Array<WeakRef<object>> = [];
  (() => {
    const marker = {};
    tracker().track(marker, "Card");
    const callback = () => {};
    refs.push(new WeakRef(callback));
    tracker().owner!.run(marker, () =>
      new EventTarget().addEventListener("x", callback, { signal: controller.signal }),
    );
  })();
  await forceCollect(8);
  // Whatever jsdom itself holds, natively, is the baseline.
  const native: Array<WeakRef<object>> = [];
  (() => {
    const callback = () => {};
    native.push(new WeakRef(callback));
    new EventTarget().addEventListener("x", callback, { signal: controller.signal });
  })();
  await forceCollect(8);
  expect(refs[0].deref() === undefined).toBe(native[0].deref() === undefined);
});
