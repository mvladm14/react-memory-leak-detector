// A production build whose runtime loads late (see late-runtime.gc.ts).
//
// Components rendered before the runtime loaded are adopted when they unmount,
// and the runtime recovers their name from the marker's `Symbol.toStringTag`,
// which must survive minification.
//
// Same setup as production.gc.ts. The runtime is loaded in the middle of the
// test — that is the point.

import "./production-env";

import React from "react";

import { installHarness, teardownHarness } from "./leak-harness";
import { compileFixture } from "./compile-fixture";
import { MINIFIERS } from "./minifiers";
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

const engine = oxcAvailable ? "oxc" : "babel";

beforeAll(() => {
  if (typeof gc !== "function") {
    throw new Error("global.gc is unavailable — see __tests__/gc-setup.ts.");
  }
});

beforeEach(() => installHarness());
afterEach(() => teardownHarness());

test("components rendered before the runtime loaded are adopted under their source names", async () => {
  expect(isProductionReact()).toBe(true);

  // One leaky and one clean component per minifier.
  const elements: React.ReactElement[] = [];
  for (const minify of MINIFIERS) {
    const leak = await compileFixture("TimerLeakComponent.tsx", { engine, minify });
    const clean = await compileFixture("CleanComponent.tsx", { engine, minify });
    elements.push(
      React.createElement(leak.exports.TimerLeakComponent, { key: `leak-${minify}` }),
      React.createElement(clean.exports.CleanComponent, { key: `clean-${minify}` }),
    );
  }

  expect(window.__heapTracker).toBeUndefined();
  const root = createTestRoot();
  root.render(React.createElement(React.Fragment, null, ...elements));
  await settle();

  // The app's `import("…/runtime")` resolves after the first render.
  await loadMinifiedRuntime();
  tracker().configure({
    leakAgeMs: 0,
    suspectThreshold: 1,
    warnCooldownMs: 0,
    sweepIntervalMs: 1_000_000_000,
    logging: false,
  });
  const events: LeakEvent[] = [];
  const unsubscribe = tracker().subscribe((e) => events.push(e));

  root.render(React.createElement("div"));
  await settle();

  // Until both verdicts are in (see late-runtime.gc.ts).
  const settled = () =>
    !row("CleanComponent") && row("TimerLeakComponent")?.stale === MINIFIERS.length;
  await forceCollect();
  for (let i = 0; i < 12 && !settled(); i++) await forceCollect();
  tracker().sweep();
  unsubscribe();
  root.unmount();

  // Every adopted instance got its source name, none "Unknown".
  expect(tracker().report().map((r) => r.component)).toEqual(["TimerLeakComponent"]);
  expect(row("TimerLeakComponent")).toMatchObject({
    live: MINIFIERS.length,
    stale: MINIFIERS.length,
  });
  expect(events.map((e) => e.component)).toEqual(["TimerLeakComponent"]);
}, 60_000);
