// Leak detection in a production build, with real garbage collection.
//
// Every fixture is instrumented, compiled, then minified by each supported
// bundler's minifier (minifiers.ts). The runtime is bundled and minified too
// (production-runtime.ts), and React runs its production build.
//
// Minifiers strip the `_heap_ && 0` closure captures and rename or drop every
// function name. Detection must not depend on either: in V8 the injected
// unmount effect references `_heap_`, which puts it in the component's
// context, and every closure the component creates holds that context.

import "./production-env";

import React from "react";

import { installHarness, teardownHarness } from "./leak-harness";
import { compileFixture, type CompiledFixture } from "./compile-fixture";
import { MINIFIERS, type MinifierName } from "./minifiers";
import { oxcAvailable } from "./oxc-available";
import {
  createTestRoot,
  isProductionReact,
  loadMinifiedRuntime,
  settle,
} from "./production-runtime";
import type { LeakEvent } from "../src/types";

const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
const tracker = () => window.__heapTracker!;
const row = (name: string) => tracker().report().find((r) => r.component === name);

async function forceCollect(cycles = 5): Promise<void> {
  for (let i = 0; i < cycles; i++) {
    gc!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

// Every leak culprit of real-leak.gc.ts with its fix.
const LEAKY = [
  "TimerLeakComponent",
  "TimeoutLeakComponent",
  "ListenerLeakComponent",
  "RafLeakComponent",
  "PromiseLeakComponent",
  "NullLeakComponent",
  "ClosureLeakComponent",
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

// The instrumentation pass the Vite plugin and Next.js wrapper run by default.
const engine = oxcAvailable ? "oxc" : "babel";

type Pipeline = { label: string; minify: MinifierName; reactCompiler?: boolean };
const PIPELINES: Pipeline[] = [
  ...MINIFIERS.map((minify) => ({ label: minify, minify })),
  // The React Compiler runs after our transform and before the minifier.
  { label: "terser + React Compiler", minify: "terser", reactCompiler: true },
];

beforeAll(async () => {
  if (typeof gc !== "function") {
    throw new Error("global.gc is unavailable — see __tests__/gc-setup.ts.");
  }
  await loadMinifiedRuntime();
}, 60_000);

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
  teardownHarness();
});

test("runs React's production build and the minified runtime", () => {
  expect(isProductionReact()).toBe(true);
  expect(typeof tracker().subscribe).toBe("function");
});

describe.each(PIPELINES)(`production build: $label (${engine} engine)`, ({ minify, reactCompiler }) => {
  const compiled = new Map<string, CompiledFixture>();
  beforeAll(async () => {
    for (const name of [...LEAKY, ...COLLECTED]) {
      compiled.set(
        name,
        await compileFixture(`${name}.tsx`, { engine, minify, reactCompiler }),
      );
    }
  }, 60_000);

  test("is minified, and the marker names survive", () => {
    for (const [name, { code, compilerProblems }] of compiled) {
      expect(compilerProblems).toEqual([]);
      // Mangled: none of the injected identifiers are left...
      expect(code).not.toMatch(/_heap_/);
      // ...but the names, which are string literals, are.
      expect(code).toContain(`${name}$Heap`);
      expect(code).toMatch(new RegExp(`["'\`]${name}["'\`]`));
      if (reactCompiler) expect(code).toMatch(/compiler-runtime/);
    }
  });

  test("leaks are reported under their source names, fixed components are collected", async () => {
    // Nothing left over from an earlier pipeline: the counts below are exact.
    for (let i = 0; i < 12 && tracker().report().length > 0; i++) await forceCollect();
    expect(tracker().report()).toEqual([]);

    const events: LeakEvent[] = [];
    const unsubscribe = tracker().subscribe((e) => events.push(e));

    const root = createTestRoot();
    root.render(
      React.createElement(
        React.Fragment,
        null,
        ...[...LEAKY, ...COLLECTED].map((name) =>
          React.createElement(compiled.get(name)!.exports[name], { key: name }),
        ),
      ),
    );
    await settle();
    // Tracked under their names: the minified code still calls the runtime.
    for (const name of [...LEAKY, ...COLLECTED]) expect(row(name)?.live).toBe(1);

    // Unmount them, keeping the root mounted as an app does.
    root.render(React.createElement("div"));
    await settle();

    // Until every verdict is in (see late-runtime.gc.ts).
    const settled = () =>
      !COLLECTED.some((name) => row(name)) &&
      LEAKY.every((name) => row(name)?.stale === 1);
    await forceCollect();
    for (let i = 0; i < 12 && !settled(); i++) await forceCollect();
    tracker().sweep();
    unsubscribe();
    root.unmount();

    for (const name of COLLECTED) expect(row(name)).toBeUndefined();
    for (const name of LEAKY) expect(row(name)).toMatchObject({ live: 1, stale: 1 });
    expect(events.map((e) => e.component).sort()).toEqual([...LEAKY].sort());
  }, 60_000);
});
