// `sampleRate`: the runtime is always loaded, first thing, and decides itself
// whether this page load takes part. One that doesn't must be as good as untouched.

// Makes this file a module: in a script, `TestWindow` would be global and clash with
// the one in runtime.test.ts when both run in the same Jest worker.
export {};

type TestWindow = Window &
  typeof globalThis & {
    __heapTracker?: any;
    __heapTrackerOptions?: Record<string, unknown>;
    __heapTrackerPluginOptions?: Record<string, unknown>;
    __heapTrackerSampled?: boolean;
  };
const w = window as TestWindow;
const native = { setInterval: w.setInterval, then: Promise.prototype.then };

function load(options: Record<string, unknown>, draw: number): void {
  w.__heapTrackerOptions = { logging: false, ...options };
  jest.spyOn(Math, "random").mockReturnValue(draw);
  jest.isolateModules(() => {
    require("../src/heap-markers-runtime-with-attribution");
  });
}

beforeEach(() => {
  delete w.__heapTracker;
  delete w.__heapTrackerOptions;
  delete w.__heapTrackerPluginOptions;
  delete w.__heapTrackerSampled;
});
afterEach(() => {
  jest.restoreAllMocks();
  w.setInterval = native.setInterval;
  Promise.prototype.then = native.then;
});

it.each([
  [1, 0.999, true], // the default
  [0.1, 0.099, true],
  [0.1, 0.1, false],
  [0, 0, false],
])("sampleRate %p, drawing %p: installed %p", (sampleRate, draw, installed) => {
  load({ sampleRate }, draw);
  expect(!!w.__heapTracker).toBe(installed);
  expect(w.setInterval !== native.setInterval).toBe(installed);
  expect(Promise.prototype.then !== native.then).toBe(installed);
});

it("a page left out starts no sweep, logs nothing, and has `__heapTracker` undefined", () => {
  const sweeps = jest.spyOn(w, "setInterval");
  const info = jest.spyOn(console, "info").mockImplementation(() => {});
  load({ sampleRate: 0, logging: true }, 0.5);
  expect(sweeps).not.toHaveBeenCalled();
  expect(info).not.toHaveBeenCalled();
  // An own property: injected code reads it all the time, and a missing property
  // of `window` is slow to find missing (src/runtime.ts).
  expect(Object.prototype.hasOwnProperty.call(w, "__heapTracker")).toBe(true);
  expect(w.__heapTracker).toBeUndefined();
});

it("draws once per page: a second copy of the runtime follows the first", () => {
  load({ sampleRate: 0.5 }, 0.9);
  expect(w.__heapTracker).toBeUndefined();
  load({ sampleRate: 0.5 }, 0.1);
  expect(w.__heapTracker).toBeUndefined();
});

it.each([10, -1, NaN, "0.1", null])("ignores %p, which isn't a share, with a warning", (sampleRate) => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  load({ sampleRate, logging: true }, 0.999);
  expect(w.__heapTracker.getOptions().sampleRate).toBe(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("a number from 0 to 1"));
});
