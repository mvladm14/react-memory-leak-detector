// The patched registration functions must behave exactly like the native ones
// (src/patches.ts). Same script, native and patched, same log. Here on jsdom;
// e2e/playwright/attribution.spec.ts does it in Chromium.

const behavior = require("./registration-behavior");

test("native, patched and owned by a component: the page can't tell them apart", async () => {
  const native = await behavior((fn) => fn());
  expect(native.length).toBeGreaterThan(80);

  window.__heapTrackerOptions = { logging: false };
  require("../src/heap-markers-runtime-with-attribution");
  expect(window.__heapTracker.owner).toBeDefined();
  expect(await behavior((fn) => fn())).toEqual(native);
  expect(window.__heapTracker.registrations()).toEqual([]);

  const marker = { [Symbol.toStringTag]: "Card$Heap" };
  window.__heapTracker.track(marker, "Card");
  expect(await behavior((fn) => window.__heapTracker.owner.run(marker, fn))).toEqual(native);
  // Scenario guard: the patches did see the owned calls.
  expect(window.__heapTracker.registrations().length).toBeGreaterThan(0);
}, 30_000);
