// How the runtime options (logging, leakAgeMs, …) reach the runtime, and which
// source wins. Four layers, each overriding the ones before it (src/config.ts):
//
//   defaults < plugin options < window.__heapTrackerOptions < configure()
//
// Plugin options arrive either compiled into the runtime's placeholder module
// (Vite plugin, Next.js wrapper) or from a block the standalone Babel plugin
// puts into each instrumented file. Those blocks run whenever their module
// does, so they must never undo what the app set.

import * as babel from "@babel/core";

type Options = Record<string, unknown>;
type ConfigModule = typeof import("../src/config");
type TestWindow = Window & {
  __heapTracker?: any;
  __heapTrackerOptions?: Options;
  __heapTrackerPluginOptions?: Options;
};
const w = window as TestWindow;

/** The config module, fresh, optionally with options compiled into the placeholder. */
function loadConfig(compiled: Options | null = null): ConfigModule {
  let mod!: ConfigModule;
  jest.isolateModules(() => {
    jest.doMock("../src/heap-markers-plugin-options", () => ({
      __esModule: true,
      default: compiled,
    }));
    mod = require("../src/config");
  });
  return mod;
}

/** An instrumented module compiled by the standalone Babel plugin (CommonJS). */
function compile(pluginOptions: Options): string {
  return babel.transformSync(
    `import React from "react";
     export function Card() { return <div />; }`,
    {
      filename: "/app/src/Card.tsx",
      babelrc: false,
      configFile: false,
      presets: [
        ["@babel/preset-react", { runtime: "classic" }],
        ["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }],
      ],
      plugins: [[require.resolve("../babel-plugin"), pluginOptions]],
    },
  )!.code!;
}

/** Evaluate a compiled module, as the bundle does when its chunk loads. */
function evaluate(code: string): void {
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("require", "module", "exports", code)(require, mod, mod.exports);
}

beforeEach(() => {
  delete w.__heapTracker;
  delete w.__heapTrackerOptions;
  delete w.__heapTrackerPluginOptions;
});

describe("option layers", () => {
  it("defaults, then plugin options, then window.__heapTrackerOptions, then configure()", () => {
    w.__heapTrackerOptions = { leakAgeMs: 2000, logging: false };
    const config = loadConfig({ leakAgeMs: 5000, warnCooldownMs: 0, suspectThreshold: 2 });
    expect(config.getOptions()).toEqual({
      logging: false, // window
      leakAgeMs: 2000, // window over plugin
      suspectThreshold: 2, // plugin
      sweepIntervalMs: 2000, // default
      warnCooldownMs: 0, // plugin
      sampleRate: 1, // default
    });
    config.configure({ suspectThreshold: 3 });
    expect(config.getOptions().suspectThreshold).toBe(3);
  });

  it("plugin options that arrive later never override the window options or configure()", () => {
    w.__heapTrackerOptions = { leakAgeMs: 2000 };
    const config = loadConfig();
    config.configure({ logging: false });
    config.setPluginOptions({ leakAgeMs: 9000, logging: true, warnCooldownMs: 5 });
    expect(config.getOptions()).toMatchObject({
      leakAgeMs: 2000,
      logging: false,
      warnCooldownMs: 5, // set by no one else: the plugin option applies
    });
  });

  it("restarts the sweep loop when a later layer changes the effective interval", () => {
    const config = loadConfig();
    const restart = jest.fn();
    config.onSweepIntervalChange(restart);
    config.setPluginOptions({ sweepIntervalMs: 500 });
    expect(restart).toHaveBeenCalledTimes(1);
    config.configure({ sweepIntervalMs: 500 }); // same effective value
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("ignores undefined values", () => {
    const config = loadConfig({ leakAgeMs: 5000 });
    config.configure({ leakAgeMs: undefined });
    expect(config.getOptions().leakAgeMs).toBe(5000);
  });

  it("getOptions() returns a copy", () => {
    const config = loadConfig();
    (config.getOptions() as Options).leakAgeMs = 1;
    expect(config.getOptions().leakAgeMs).toBe(10000);
  });
});

describe("standalone Babel plugin: the per-file block", () => {
  const RUNTIME = "../src/runtime";
  const loadRuntime = () =>
    jest.isolateModules(() => {
      require(RUNTIME);
    });

  beforeEach(() => {
    jest.useFakeTimers(); // the runtime starts its sweep loop
    jest.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("is injected only with non-default runtime options, and never sets window.__heapTrackerOptions", () => {
    expect(compile({})).not.toMatch(/__heapTracker\w*Options/);
    expect(compile({ leakAgeMs: 10000, logging: true })).not.toMatch(/__heapTracker\w*Options/);
    const code = compile({ leakAgeMs: 5000 });
    expect(code).toContain("__heapTrackerPluginOptions");
    expect(code).not.toContain("__heapTrackerOptions");
  });

  it("modules that run before the runtime: the first sets the plugin options, the runtime reads them", () => {
    w.__heapTrackerOptions = { logging: false };
    evaluate(compile({ leakAgeMs: 5000 }));
    evaluate(compile({ leakAgeMs: 7000 })); // a later copy: ignored
    loadRuntime();
    expect(w.__heapTracker.getOptions()).toMatchObject({ leakAgeMs: 5000, logging: false });
    expect(w.__heapTrackerOptions).toEqual({ logging: false }); // untouched
  });

  it("a lazily loaded chunk doesn't undo the app's options (the reported bug)", () => {
    // The app's own options, before the runtime loads.
    w.__heapTrackerOptions = { leakAgeMs: 5000 };
    // The entry chunk's instrumented modules run, then the runtime loads.
    const chunkCode = compile({ logging: false, sweepIntervalMs: 4000 });
    evaluate(chunkCode);
    loadRuntime();
    // The app adjusts the tracker at runtime.
    w.__heapTracker.configure({ leakAgeMs: 3000, logging: true });
    const before = w.__heapTracker.getOptions();
    // A route's chunk loads later and its module runs.
    evaluate(chunkCode);
    expect(w.__heapTracker.getOptions()).toEqual(before);
    expect(before).toMatchObject({ leakAgeMs: 3000, logging: true, sweepIntervalMs: 4000 });
  });

  it("a module that runs after the runtime loaded hands the options to it, below the app's", () => {
    w.__heapTrackerOptions = { leakAgeMs: 2000 };
    loadRuntime();
    w.__heapTracker.configure({ logging: true });
    evaluate(compile({ leakAgeMs: 5000, logging: false, warnCooldownMs: 0 }));
    expect(w.__heapTracker.getOptions()).toMatchObject({
      leakAgeMs: 2000, // window wins
      logging: true, // configure() wins
      warnCooldownMs: 0, // plugin
    });
  });
});

describe("sweepIntervalMs: the sweep loop never spins", () => {
  // setInterval treats a delay of 0, below 0, NaN, or at least 2^31 as 0. The
  // tests read the delay handed to setInterval rather than running the timers,
  // so a regression fails instead of hanging.
  let delays: number[];
  let warn: jest.SpyInstance;

  const loadRuntime = () =>
    jest.isolateModules(() => {
      require("../src/runtime");
    });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, "info").mockImplementation(() => {});
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    delays = [];
    const real = global.setInterval;
    jest.spyOn(global, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms as number);
      return real(fn, 1_000_000_000);
    }) as typeof setInterval);
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([0, -5, NaN, "500", null])("ignores %p from configure(), with a warning", (value) => {
    loadRuntime();
    w.__heapTracker.configure({ sweepIntervalMs: value });
    expect(delays).toEqual([2000]); // not restarted
    expect(w.__heapTracker.getOptions().sweepIntervalMs).toBe(2000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ignoring sweepIntervalMs"));
  });

  it("ignores it in window.__heapTrackerOptions and plugin options too", () => {
    w.__heapTrackerPluginOptions = { sweepIntervalMs: -1 };
    w.__heapTrackerOptions = { sweepIntervalMs: 0 };
    loadRuntime();
    expect(delays).toEqual([2000]);
    w.__heapTracker.setPluginOptions({ sweepIntervalMs: 0 });
    expect(delays).toEqual([2000]);
  });

  it("warns only with logging on", () => {
    w.__heapTrackerOptions = { sweepIntervalMs: 0, logging: false };
    loadRuntime();
    w.__heapTracker.configure({ sweepIntervalMs: -1 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("caps Infinity and other delays browsers can't hold, instead of wrapping to 0", () => {
    loadRuntime();
    w.__heapTracker.configure({ sweepIntervalMs: Infinity });
    w.__heapTracker.configure({ sweepIntervalMs: 2 ** 31 });
    w.__heapTracker.configure({ sweepIntervalMs: 500 });
    expect(delays).toEqual([2000, 2_147_483_647, 2_147_483_647, 500]);
    expect(w.__heapTracker.getOptions().sweepIntervalMs).toBe(500);
    expect(warn).not.toHaveBeenCalled();
  });
});
