// Sweep, report, and forced-GC entry points.
//
// `bucketLiveEntries` walks the live set, drops GC'd entries, and tallies
// live / stale / awaiting-GC counts per component name. It's shared between
// `sweep` (which fires warnings + listener events) and `report` (which
// returns a snapshot).
//
// An instance unmounted for `leakAgeMs` is only *stale* (a leak) once a major
// garbage collection has run since and left it in memory. Until then it is
// `awaitingGc`: it may simply not have been collected yet. See witness.ts.

import { _config } from "./config.js";
import { extension } from "./extension.js";
import { getStats, live } from "./store.js";
import {
  emitLeak,
  emitStillRunning,
  hasListeners,
  isNews,
  type Told,
} from "./subscribers.js";
import type { LiveEntry, ReportRow, Retainer } from "./types.js";
import { isOverAge, survivedGc, syncWitness } from "./witness.js";

type Bucket = {
  live: number;
  stale: number;
  awaitingGc: number;
  staleEntries: LiveEntry[];
};

const emptyBucket = (): Bucket => ({
  live: 0,
  stale: 0,
  awaitingGc: 0,
  staleEntries: [],
});

function bucketLiveEntries(): Map<string, Bucket> {
  const now = Date.now();
  const perName = new Map<string, Bucket>();

  live.forEach((entry) => {
    if (!entry.ref.deref()) {
      live.delete(entry);
      return;
    }
    syncWitness(entry, now);
    let bucket = perName.get(entry.componentName);
    if (!bucket) {
      bucket = emptyBucket();
      perName.set(entry.componentName, bucket);
    }
    bucket.live += 1;
    if (!isOverAge(entry, now)) return;
    if (survivedGc(entry)) {
      bucket.stale += 1;
      bucket.staleEntries.push(entry);
    } else bucket.awaitingGc += 1;
  });

  return perName;
}

/** `{ retainers }` with attribution, nothing without. */
function retainersOf(bucket: Bucket): { retainers?: Retainer[] } {
  return extension.current
    ? { retainers: extension.current.retainersOf(bucket.staleEntries) }
    : {};
}

/** `setInterval ×2 (Card › useTick)` */
function label({ kind, detail, count, owner }: Retainer): string {
  return `${kind}${detail ? ` ${detail}` : ""}${count > 1 ? ` ×${count}` : ""} (${owner})`;
}

/** What the console has been told of; see subscribers.ts. */
const toldConsole: Told = new Map();

/** Report registrations that outlived their component. */
function sweepStillRunning(now: number, perName: Map<string, Bucket>): void {
  extension.current?.orphans(now).forEach((found, component) => {
    const running = found.filter((r) => r.count >= _config.suspectThreshold);
    if (running.length === 0) return;
    if (_config.logging && isNews(toldConsole, running)) {
      // eslint-disable-next-line no-console
      console.warn(
        `[heap-leak] Still running after unmount: ${component} — ${running.map(label).join(", ")}. The component unmounted >${_config.leakAgeMs / 1000}s ago and was freed, but nothing stopped this`,
      );
    }
    const bucket = perName.get(component);
    emitStillRunning(
      {
        type: "still-running",
        component,
        stale: bucket?.stale ?? 0,
        live: bucket?.live ?? 0,
        leakAgeMs: _config.leakAgeMs,
        at: now,
        stillRunning: running,
      },
      running,
    );
  });
}

export function sweep(): void {
  const now = Date.now();
  const perName = bucketLiveEntries();

  perName.forEach((bucket, name) => {
    const s = getStats(name);
    const cooldownPassed = now - s.lastWarnedAt > _config.warnCooldownMs;
    if (bucket.stale >= _config.suspectThreshold && cooldownPassed) {
      s.lastWarnedAt = now;
      const attribution = retainersOf(bucket);
      if (_config.logging) {
        const suspects = attribution.retainers?.map(label).join(", ");
        // eslint-disable-next-line no-console
        console.warn(
          `[heap-leak] Suspected leak: ${name} — ${bucket.stale} instance(s) unmounted >${_config.leakAgeMs / 1000}s ago still retained after garbage collection (live ${bucket.live} total)${suspects ? `. Still active: ${suspects}` : ""}`,
        );
      }
      if (hasListeners()) {
        emitLeak({
          type: "leak",
          component: name,
          stale: bucket.stale,
          live: bucket.live,
          leakAgeMs: _config.leakAgeMs,
          at: now,
          ...attribution,
        });
      }
    }
  });

  sweepStillRunning(now, perName);
}

export function report(): ReportRow[] {
  const now = Date.now();
  const perName = bucketLiveEntries();
  const running = extension.current?.orphans(now) ?? new Map<string, Retainer[]>();
  const rows: ReportRow[] = [];

  // A component that left something running is listed even if none of its
  // instances is in memory any more.
  new Set([...perName.keys(), ...running.keys()]).forEach((name) => {
    const bucket = perName.get(name) ?? emptyBucket();
    const stillRunning = running.get(name);
    const s = getStats(name);
    rows.push({
      component: name,
      live: bucket.live,
      stale: bucket.stale,
      awaitingGc: bucket.awaitingGc,
      lastRenderSecsAgo: Number(((now - s.lastRegisteredAt) / 1000).toFixed(1)),
      ...retainersOf(bucket),
      ...(stillRunning ? { stillRunning } : null),
    });
  });

  rows.sort(
    (a, b) =>
      b.stale - a.stale ||
      (b.stillRunning?.length ?? 0) - (a.stillRunning?.length ?? 0) ||
      b.live - a.live,
  );

  if (_config.logging) {
    // eslint-disable-next-line no-console
    console.table(
      rows.map(({ retainers, stillRunning, ...row }) => ({
        ...row,
        ...(retainers ? { retainers: retainers.map(label).join(", ") } : null),
        ...(stillRunning ? { stillRunning: stillRunning.map(label).join(", ") } : null),
      })),
    );
  }
  return rows;
}

export function forceGc(): void {
  const w = window as typeof window & { gc?: () => void };
  if (typeof w.gc === "function") {
    w.gc();
    if (_config.logging) {
      // eslint-disable-next-line no-console
      console.info("[heap-leak] window.gc() invoked; re-sweeping.");
    }
  } else {
    if (_config.logging) {
      // eslint-disable-next-line no-console
      console.info(
        '[heap-leak] window.gc not available. Start Chrome with --js-flags="--expose-gc" to enable.',
      );
    }
  }
  sweep();
}
