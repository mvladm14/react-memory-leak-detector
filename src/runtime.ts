// Live memory-leak detector runtime. Companion to ../babel-plugin.js.
//
// The babel plugin injects a `Foo$Heap` marker object (held in a useRef) into
// every component/hook, in dev and in production builds that opt in. This
// module wraps each marker in a WeakRef and a FinalizationRegistry. A marker
// that survives well past its render means some closure is still retaining
// it — i.e. a leak. "Survives" means: still reachable after a garbage
// collection that ran once it had been unmounted for `leakAgeMs`. Before any
// collection, being in memory proves nothing.
//
// Importing this module installs `window.__heapTracker` and starts the sweep
// loop. Intended to be loaded once at app boot, in dev (and, opted in, in
// production). See README.md.
//
// Implementation is split across:
//   - types.ts        : shared types
//   - config.ts       : runtime config: layers, configure(), getOptions()
//   - heap-markers-plugin-options.ts : plugin options, compiled in at build time
//   - store.ts        : live set, stats map, FinalizationRegistry
//   - lifecycle.ts    : track / markMounted / markUnmounted
//   - subscribers.ts  : subscribe / emitLeak (stale-leak pub-sub)
//   - witness.ts      : proof a major collection ran since an instance went stale
//   - sweep.ts        : sweep / report / forceGc
//   - support.ts      : WeakRef / FinalizationRegistry feature detection
//   - extension.ts    : where attribution (development only) plugs in
//
// This file is the public entry: it assembles the api, installs it on window,
// and runs the sweep loop.

import {
  _config,
  configure,
  getOptions,
  onSweepIntervalChange,
  setPluginOptions,
} from "./config.js";
import { extension } from "./extension.js";
import { markMounted, markUnmounted, track } from "./lifecycle.js";
import { forceGc, report, sweep } from "./sweep.js";
import { subscribe } from "./subscribers.js";
import { supported } from "./support.js";
import type { HeapTrackerOptions, TrackerApi } from "./types.js";

export type {
  HeapTrackerOptions,
  LeakEvent,
  LeakListener,
  RegistrationKind,
  RegistrationRow,
  Retainer,
} from "./types.js";

const api: TrackerApi = {
  track,
  markMounted,
  markUnmounted,
  sweep,
  report,
  forceGc,
  configure,
  getOptions,
  subscribe,
  registrations: () => extension.current?.registrations() ?? [],
  setPluginOptions,
};

declare global {
  interface Window {
    __heapTracker?: TrackerApi;
    /**
     * Set before the runtime loads to configure it without a code import-order
     * step. Overrides the runtime options passed to the build plugin;
     * `configure()` overrides it. Read once, when the runtime loads.
     */
    __heapTrackerOptions?: Partial<HeapTrackerOptions>;
    /** @internal Whether `sampleRate` picked this page load. */
    __heapTrackerSampled?: boolean;
    /** @internal Set by code the standalone Babel plugin injects; see config.ts. */
    __heapTrackerPluginOptions?: Partial<HeapTrackerOptions>;
  }
}

let intervalId: ReturnType<typeof setInterval> | null = null;

/** The longest timer delay browsers honor (2^31 - 1 ms); a longer one runs as 0. */
const MAX_TIMER_DELAY = 2_147_483_647;

function startSweepLoop(): void {
  if (typeof document === "undefined") return;
  if (intervalId !== null) return;
  intervalId = setInterval(() => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "visible"
    )
      sweep();
  }, Math.min(_config.sweepIntervalMs, MAX_TIMER_DELAY));
}

function restartSweepLoop(): void {
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
  startSweepLoop();
}

function install(): void {
  extension.current?.install(api);
  window.__heapTracker = api;

  // `configure({ sweepIntervalMs: ... })` needs to restart the loop with the
  // new cadence — config.ts owns the change notification, we own the loop.
  onSweepIntervalChange(restartSweepLoop);
  startSweepLoop();

  if (_config.logging) {
    // eslint-disable-next-line no-console
    console.info(
      "[heap-leak] tracker installed. Run window.__heapTracker.report() for a live table.",
    );
  }
}

// Install once. A second evaluation of this module (HMR reload, a duplicate
// import, or the dep being pulled in under two specifiers) must NOT replace the
// live tracker with a fresh, empty-state one or start a second sweep loop — the
// injected markers all call the original `window.__heapTracker`, so we keep it.
//
// Without WeakRef / FinalizationRegistry, or in a page load that `sampleRate`
// leaves out, install nothing: the injected code does nothing when
// `window.__heapTracker` is missing.
if (typeof window !== "undefined" && !window.__heapTracker) {
  if (supported) {
    // Decided here rather than by whether the app loads the runtime, so that it
    // can load it first thing, before the first screen, in either case. Once per
    // page: a second copy of this module must not draw again.
    window.__heapTrackerSampled ??= Math.random() < _config.sampleRate;
    if (window.__heapTrackerSampled) install();
    // The injected code keeps asking for the tracker. Browsers take several times
    // as long to find that `window` lacks a property (it might name a frame or an
    // element) as to read one that is undefined.
    else window.__heapTracker = undefined;
  } else if (_config.logging) {
    // eslint-disable-next-line no-console
    console.info(
      "[heap-leak] tracker not installed: this browser lacks WeakRef or FinalizationRegistry.",
    );
  }
}
