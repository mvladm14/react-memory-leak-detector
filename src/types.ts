// Shared types for the runtime tracker. Companion to ../babel-plugin.js.

export type LiveEntry = {
  ref: WeakRef<object>;
  componentName: string;
  createdAt: number;
  mountCount: number;
  unmountedAt: number | null;
  /**
   * Set while the instance is stale (see witness.ts). Its object being gone
   * means a major collection has run since the instance went stale.
   */
  witness: Witness | null;
  /**
   * The component or hook that called this one, for `Card › useTick`. Only
   * hooks have one, and only with attribution (attribution.ts).
   */
  parent: LiveEntry | null;
};

/** A released old-generation object, shared by the instances that went stale in one job. */
export type Witness = { ref: WeakRef<object> };

export type ComponentStats = {
  lastRegisteredAt: number;
  lastWarnedAt: number;
};

export type LeakEvent = {
  /**
   * - `"leak"`: unmounted instances are still in memory (`stale` of them).
   * - `"still-running"`: the instances were freed, but something they registered
   *   still runs (`stillRunning`). Development only.
   */
  type: "leak" | "still-running";
  /** Component / hook name (matches `ComponentName` in the `ComponentName$Heap` heap-snapshot marker). */
  component: string;
  /**
   * Number of instances unmounted ≥ leakAgeMs ago that are still reachable
   * after a garbage collection that ran once they had been unmounted that long.
   */
  stale: number;
  /** Total live (reachable) instances, including mounted + recently-unmounted + leaked. */
  live: number;
  /** Threshold (ms) used to classify an unmounted instance as stale. */
  leakAgeMs: number;
  /** Timestamp (ms since epoch) at which the event was fired. */
  at: number;
  /**
   * What the stale instances registered and never undid: the prime suspects.
   * Empty when none is left, so something else holds them. Absent without
   * attribution (production builds), and in `"still-running"` events.
   */
  retainers?: Retainer[];
  /**
   * In `"still-running"` events: what the component registered that still runs
   * although it unmounted ≥ leakAgeMs ago and was freed.
   */
  stillRunning?: Retainer[];
};

export type LeakListener = (event: LeakEvent) => void;

export type RegistrationKind =
  | "setTimeout"
  | "setInterval"
  | "requestAnimationFrame"
  | "requestIdleCallback"
  | "addEventListener"
  | "promise"
  | "await"
  | "IntersectionObserver"
  | "ResizeObserver"
  | "MutationObserver"
  | "PerformanceObserver";

/** Active registrations of one kind made by one component or hook. */
export type Retainer = {
  /** Who registered it, e.g. `Card › useTick`. */
  owner: string;
  kind: RegistrationKind;
  /** What it is attached to, e.g. `"resize" on window`. */
  detail?: string;
  count: number;
};

/** One entry of the ledger: `window.__heapTracker.registrations()`. */
export type RegistrationRow = {
  owner: string;
  kind: RegistrationKind;
  detail?: string;
  ageSecs: number;
  /** Whether the component that made it is mounted, unmounted, or freed. */
  ownerState: "mounted" | "unmounted" | "freed";
};

export type ReportRow = {
  component: string;
  live: number;
  /** Unmounted ≥ leakAgeMs ago and still in memory after a garbage collection: leaked. */
  stale: number;
  /**
   * Unmounted ≥ leakAgeMs ago but no garbage collection has run since: they
   * may just not have been collected yet, so they aren't reported.
   */
  awaitingGc: number;
  lastRenderSecsAgo: number;
  /** See `LeakEvent.retainers`. */
  retainers?: Retainer[];
  /** See `LeakEvent.stillRunning`. Such a component is listed even if `live` is 0. */
  stillRunning?: Retainer[];
};

/** `window.__heapTracker`. */
export type TrackerApi = {
  track(instance: object, componentName: string): void;
  markMounted(instance: object): void;
  markUnmounted(instance: object): void;
  sweep(): void;
  report(): ReportRow[];
  forceGc(): void;
  configure(options: Partial<HeapTrackerOptions>): void;
  getOptions(): HeapTrackerOptions;
  /** Be told about leaks, and about what still runs after its component was freed. */
  subscribe(listener: LeakListener): () => void;
  /** Every active registration and who made it. Development only; `[]` elsewhere. */
  registrations(): RegistrationRow[];
  /** @internal Called by code the Babel plugin injects; see config.ts. */
  setPluginOptions(options: Partial<HeapTrackerOptions>): void;
  /** @internal Called by injected code, with attribution only; see owner.ts. */
  owner?: OwnerApi;
};

/** @internal What injected code calls to say whose code is running. */
export type OwnerApi = {
  run<T>(marker: object, fn: () => T): T;
  enter(marker: object): Frame;
  pause(frame: Frame, value: unknown): void;
  resume(frame: Frame): void;
  leave(frame: Frame): void;
  enterHook(marker: object): LiveEntry | null;
  exitHook(previous: LiveEntry | null): void;
};

/** @internal One call of an async function. */
export type Frame = { owner: LiveEntry; caller: LiveEntry | null };

export type HeapTrackerOptions = {
  logging: boolean;
  leakAgeMs: number;
  suspectThreshold: number;
  sweepIntervalMs: number;
  warnCooldownMs: number;
  /**
   * The share of page loads, from 0 to 1, that the tracker installs itself in.
   * Read once, when the runtime loads.
   */
  sampleRate: number;
};
