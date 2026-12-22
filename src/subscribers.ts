// Pub/sub for leak events, fired from the sweep loop only.
//
// `"leak"` events have the same gating as the console warning: a component's
// stale count reaches `suspectThreshold`, and its `warnCooldownMs` has passed.
// They repeat for as long as the leak is there.
//
// `"still-running"` events don't repeat, since running for good can be what the
// app wants (a token refresh, say). Each listener hears of a registration once,
// and again only when there are more of them than ever: that is what a leak
// looks like. Once *per listener*, so one that subscribes later, such as from
// the DevTools console, is told what was found before.

import { _config } from "./config.js";
import type { LeakEvent, LeakListener, Retainer } from "./types.js";

/** The most of each registration someone has been told of. */
export type Told = Map<string, number>;

const listeners = new Map<LeakListener, Told>();

export function subscribe(listener: LeakListener): () => void {
  if (!listeners.has(listener)) listeners.set(listener, new Map());
  return () => {
    listeners.delete(listener);
  };
}

export function hasListeners(): boolean {
  return listeners.size > 0;
}

/**
 * Whether any of `running` is news to someone, who counts as told from now on.
 * (News is more than ever, not more than last time: a poller that re-schedules
 * itself is gone for a moment each round.)
 */
export function isNews(told: Told, running: Retainer[]): boolean {
  let news = false;
  running.forEach(({ owner, kind, detail, count }) => {
    const key = JSON.stringify([owner, kind, detail]);
    if (count <= (told.get(key) ?? 0)) return;
    told.set(key, count);
    news = true;
  });
  return news;
}

export function emitLeak(event: LeakEvent): void {
  listeners.forEach((_told, listener) => call(listener, event));
}

export function emitStillRunning(event: LeakEvent, running: Retainer[]): void {
  listeners.forEach((told, listener) => {
    if (isNews(told, running)) call(listener, event);
  });
}

function call(listener: LeakListener, event: LeakEvent): void {
  try {
    listener(event);
  } catch (err) {
    if (_config.logging) {
      // eslint-disable-next-line no-console
      console.error("[heap-leak] listener threw:", err);
    }
  }
}
