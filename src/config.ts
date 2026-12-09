// Runtime configuration. Mutable so that `configure()` can hot-update behavior
// (e.g. logging, thresholds, sweep cadence) without re-importing the module.
//
// `_config` is the merge of four layers, each overriding the ones before it:
//
//   1. defaults
//   2. plugin options: compiled into ./heap-markers-plugin-options.js by the
//      Vite plugin / Next.js wrapper, or set on
//      `window.__heapTrackerPluginOptions` by code the Babel plugin injects
//   3. `window.__heapTrackerOptions`, set by the app before the runtime loads
//   4. `configure()` calls at runtime
//
// Kept apart so plugin options that arrive late never undo what the app set.

import bundledPluginOptions from "./heap-markers-plugin-options.js";
import type { HeapTrackerOptions } from "./types.js";

type Options = Partial<HeapTrackerOptions>;

const DEFAULTS: HeapTrackerOptions = {
  logging: true,
  leakAgeMs: 10_000,
  suspectThreshold: 1,
  sweepIntervalMs: 2_000,
  warnCooldownMs: 30_000,
};

export const _config: HeapTrackerOptions = { ...DEFAULTS };

/** Values dropped by `defined()`, reported once the layers are merged. */
const ignored: string[] = [];

/**
 * Only the options actually set. A `sweepIntervalMs` that isn't a positive
 * number is dropped too: `setInterval` would run it as 0.
 */
function defined(options: Options | null | undefined): Options {
  const out: Record<string, unknown> = {};
  if (options && typeof options === "object") {
    for (const [key, value] of Object.entries(options)) {
      if (value === undefined) continue;
      if (key === "sweepIntervalMs" && !(typeof value === "number" && value > 0)) {
        ignored.push(`sweepIntervalMs: ${String(value)}`);
        continue;
      }
      out[key] = value;
    }
  }
  return out as Options;
}

const hasWindow = typeof window !== "undefined";
const w = (hasWindow ? window : {}) as {
  __heapTrackerOptions?: Options;
  __heapTrackerPluginOptions?: Options;
};

let pluginLayer: Options = {
  ...defined(bundledPluginOptions),
  ...defined(w.__heapTrackerPluginOptions),
};
const windowLayer: Options = defined(w.__heapTrackerOptions);
let runtimeLayer: Options = {};

const intervalChangeListeners = new Set<() => void>();

function recompute(): void {
  const oldInterval = _config.sweepIntervalMs;
  Object.assign(_config, DEFAULTS, pluginLayer, windowLayer, runtimeLayer);
  if (ignored.length && _config.logging) {
    // eslint-disable-next-line no-console
    console.warn(
      `[heap-leak] ignoring ${ignored.join(", ")}: it must be a positive number of milliseconds.`,
    );
  }
  ignored.length = 0;
  if (_config.sweepIntervalMs !== oldInterval) {
    intervalChangeListeners.forEach((cb) => cb());
  }
}
recompute();

/**
 * Register a callback that fires when the effective `sweepIntervalMs`
 * changes. Used by the sweep loop to restart itself with the new cadence.
 */
export function onSweepIntervalChange(cb: () => void): void {
  intervalChangeListeners.add(cb);
}

/** Layer 4: update options at runtime. Overrides every other layer. */
export function configure(options: Options): void {
  runtimeLayer = { ...runtimeLayer, ...defined(options) };
  recompute();
}

/** Layer 2, from code the Babel plugin injected that ran after the runtime. */
export function setPluginOptions(options: Options): void {
  pluginLayer = { ...pluginLayer, ...defined(options) };
  recompute();
}

/** The options in effect (a copy). */
export function getOptions(): HeapTrackerOptions {
  return { ..._config };
}
