// Lifecycle hooks invoked from babel-injected code.
//
// `track` is called once at component render with the marker instance. The
// `markMounted` / `markUnmounted` pair is called from a synthetic useEffect
// injected by the babel plugin. We counter-track mounts because StrictMode
// double-invokes effects (run → cleanup → run); `unmountedAt` is only set
// when the counter actually returns to zero.
//
// Late adoption: the runtime is usually loaded with a fire-and-forget dynamic
// `import()` that resolves AFTER React's first render and commit. Every
// component in the initial tree therefore calls `track()` while
// `window.__heapTracker` is still absent, and the injected code never retries
// (the marker lives in a useRef). To avoid losing the app shell, layouts and
// the landing route for good, `markMounted` / `markUnmounted` adopt a marker
// they have never seen: the component name is recovered from the marker's
// `Symbol.toStringTag` (`ComponentName$Heap`), the instance is tracked, and
// the mount/unmount is then applied normally.

import { extension } from "./extension.js";
import { getStats, instanceToEntry, live, registry } from "./store.js";
import type { LiveEntry } from "./types.js";
import { syncWitness } from "./witness.js";

const MARKER_SUFFIX = "$Heap";

/** Entries made by `ownerOf` for instances the tracker hasn't registered yet. */
const unregistered = new WeakMap<object, LiveEntry>();

function createEntry(instance: object, componentName: string): LiveEntry {
  return {
    ref: new WeakRef(instance),
    componentName,
    createdAt: Date.now(),
    mountCount: 0,
    unmountedAt: null,
    witness: null,
    parent: null,
  };
}

function register(instance: object, componentName: string): LiveEntry {
  const now = Date.now();
  const entry = unregistered.get(instance) ?? createEntry(instance, componentName);
  unregistered.delete(instance);
  entry.parent = extension.current?.parentFor(componentName) ?? null;
  live.add(entry);
  instanceToEntry.set(instance, entry);
  registry.register(instance, entry);

  const s = getStats(componentName);
  s.lastRegisteredAt = now;
  return entry;
}

export function track(instance: object, componentName: string): void {
  register(instance, componentName);
}

/**
 * Recover the component name from a marker created by the plugin:
 * `{ [Symbol.toStringTag]: "ComponentName$Heap" }`. Falls back to the
 * constructor name (markers from plugin versions up to 1.4.2), then "Unknown".
 */
export function componentNameOf(instance: object): string {
  const tag = (instance as { [Symbol.toStringTag]?: unknown })[
    Symbol.toStringTag
  ];
  let raw = typeof tag === "string" ? tag : "";
  if (!raw) {
    const ctor = (instance as { constructor?: unknown }).constructor;
    raw = typeof ctor === "function" ? ctor.name : "";
  }
  if (!raw) return "Unknown";
  return raw.endsWith(MARKER_SUFFIX)
    ? raw.slice(0, -MARKER_SUFFIX.length)
    : raw;
}

/** Track an instance that rendered before the runtime was installed. */
function adopt(instance: object): LiveEntry {
  return register(instance, componentNameOf(instance));
}

/**
 * The entry to attribute an instance's registrations to. Its code can run
 * before the tracker has seen it, when it rendered before the runtime loaded.
 * That must not register it: `markUnmounted` takes its own first sighting to
 * mean "was mounted", which a registered entry that never mounted would hide.
 */
export function ownerOf(instance: object): LiveEntry {
  let entry = instanceToEntry.get(instance) ?? unregistered.get(instance);
  if (!entry) {
    entry = createEntry(instance, componentNameOf(instance));
    unregistered.set(instance, entry);
  }
  return entry;
}

export function markMounted(instance: object): void {
  const entry = instanceToEntry.get(instance) ?? adopt(instance);
  entry.mountCount += 1;
  entry.unmountedAt = null;
  syncWitness(entry, Date.now());
}

export function markUnmounted(instance: object): void {
  let entry = instanceToEntry.get(instance);
  if (!entry) {
    // First sighting is the unmount itself: the mount happened before the
    // runtime loaded. Adopt it as already-unmounted so the sweep can judge it.
    entry = adopt(instance);
  } else {
    if (entry.mountCount === 0) return;
    entry.mountCount -= 1;
    if (entry.mountCount !== 0) return;
  }
  const now = Date.now();
  entry.unmountedAt = now;
  // With `leakAgeMs: 0` the instance is stale at once: give it its witness
  // now, so a collection before the next sweep counts.
  syncWitness(entry, now);
}
