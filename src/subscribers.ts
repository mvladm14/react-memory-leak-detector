// Pub/sub for stale-leak events. Listeners only fire from the sweep loop when
// a component's stale count crosses `suspectThreshold` and the per-component
// `warnCooldownMs` has elapsed — same gating as the console warning.

import { _config } from "./config.js";
import type {
  LeakEvent,
  LeakListener,
  OrphanEvent,
  OrphanListener,
} from "./types.js";

const listeners = new Set<LeakListener>();
// Kept apart from leak events, so a sink fed by `subscribe()` sees no new kind
// of event.
const orphanListeners = new Set<OrphanListener>();

export function subscribe(listener: LeakListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function hasListeners(): boolean {
  return listeners.size > 0;
}

export function subscribeOrphans(listener: OrphanListener): () => void {
  orphanListeners.add(listener);
  return () => {
    orphanListeners.delete(listener);
  };
}

export function emitLeak(event: LeakEvent): void {
  emit(listeners, event);
}

export function emitOrphan(event: OrphanEvent): void {
  emit(orphanListeners, event);
}

function emit<E>(to: Set<(event: E) => void>, event: E): void {
  to.forEach((listener) => {
    try {
      listener(event);
    } catch (err) {
      if (_config.logging) {
        // eslint-disable-next-line no-console
        console.error("[heap-leak] listener threw:", err);
      }
    }
  });
}
