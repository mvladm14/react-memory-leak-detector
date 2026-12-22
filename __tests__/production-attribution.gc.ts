// Attribution in a production build (`production: { attribution: true }`), with real
// garbage collection. Same setup as production.gc.ts: each supported bundler's
// minifier, the runtime minified as well, React's production build.
//
// Minifiers rename and inline every helper the injected code consists of. What has to
// survive is what a report is made of: who owns what, through hooks and `await`.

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

// [component, what it must be blamed on]
const LEAKS: Array<[string, string[]]> = [
  ["TimerLeakComponent", ["TimerLeakComponent: setInterval"]],
  ["TimeoutLeakComponent", ["TimeoutLeakComponent: setTimeout"]],
  ["ListenerLeakComponent", ['ListenerLeakComponent: addEventListener "ping" on EventTarget']],
  ["RafLeakComponent", ["RafLeakComponent: requestAnimationFrame"]],
  ["PromiseLeakComponent", ["PromiseLeakComponent: promise"]],
  ["NullLeakComponent", ['NullLeakComponent: addEventListener "keydown" on EventTarget']],
  ["ClosureLeakComponent", []],
  // In HookLeakComponent.tsx: registered after an `await`, by a hook that a hook calls.
  ["useInner", ["HookLeakComponent › useOuter › useInner: setInterval"]],
];
const FIXTURES = [...LEAKS.map(([name]) => name).filter((n) => n !== "useInner"), "HookLeakComponent"];
const COLLECTED = [
  "CleanComponent",
  "TimerFixedComponent",
  "TimeoutFixedComponent",
  "ListenerFixedComponent",
  "RafFixedComponent",
  "PromiseFixedComponent",
  "NullFixedComponent",
];

const engine = oxcAvailable ? "oxc" : "babel";
type Pipeline = { label: string; minify: MinifierName; reactCompiler?: boolean };
const PIPELINES: Pipeline[] = [
  ...MINIFIERS.map((minify) => ({ label: minify, minify })),
  { label: "terser + React Compiler", minify: "terser", reactCompiler: true },
];

beforeAll(async () => {
  await loadMinifiedRuntime("terser", "heap-markers-runtime-with-attribution.ts");
  expect(isProductionReact()).toBe(true);
  expect(tracker().owner).toBeDefined();
});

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

test.each(PIPELINES)("leaks name their cause, fixed components are collected ($label)", async (pipeline) => {
  const { minify, reactCompiler } = pipeline;
  const compiled = new Map<string, CompiledFixture>();
  for (const name of [...FIXTURES, ...COLLECTED]) {
    const fixture = await compileFixture(`${name}.tsx`, {
      engine,
      minify,
      reactCompiler,
      pluginOptions: { attribution: true },
    });
    expect(fixture.compilerProblems).toEqual([]);
    expect(fixture.code).not.toMatch(/_heap_/); // mangled
    compiled.set(name, fixture);
  }
  for (let i = 0; i < 12 && tracker().report().length > 0; i++) await forceCollect();
  expect(tracker().report()).toEqual([]); // nothing left of the last pipeline

  const events: LeakEvent[] = [];
  const unsubscribe = tracker().subscribe((e) => events.push(e));
  const root = createTestRoot();
  root.render(
    React.createElement(
      React.Fragment,
      null,
      ...[...FIXTURES, ...COLLECTED].map((name) =>
        React.createElement(compiled.get(name)!.exports[name], { key: name }),
      ),
    ),
  );
  await settle();
  root.render(React.createElement("div"));
  await settle();

  const settled = () =>
    !COLLECTED.some(row) && LEAKS.every(([name]) => row(name)?.stale === 1);
  await forceCollect();
  for (let i = 0; i < 12 && !settled(); i++) await forceCollect();
  tracker().sweep();
  unsubscribe();
  root.unmount();

  for (const [name, expected] of LEAKS) {
    const leak = events.filter((e) => e.component === name).pop();
    expect([
      name,
      leak?.retainers?.map((r) => `${r.owner}: ${r.kind}${r.detail ? ` ${r.detail}` : ""}`),
    ]).toEqual([name, expected]);
  }
  for (const name of COLLECTED) {
    expect(row(name)).toBeUndefined();
    expect(tracker().registrations().filter((r) => r.owner === name)).toEqual([]);
  }
});
