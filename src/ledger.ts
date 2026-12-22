// The retainer ledger: every timer, listener, promise reaction and observer
// that a component or hook registered and that hasn't ended yet.
//
// An entry leaves the ledger when it is undone (cleared, removed,
// disconnected), when it runs for the last time, or when what it is attached
// to is gone: a listener on an element that was removed and collected needs no
// cleanup and is not a finding.
//
// The ledger must not keep anything alive. An entry holds its owner (a tracker
// entry, which holds its marker weakly) and a WeakRef to its target, never the
// callback.

import { _config } from "./config.js";
import type {
  LiveEntry,
  RegistrationKind,
  RegistrationRow,
  Retainer,
} from "./types.js";
import { isOverAge, survivedGc, syncWitness } from "./witness.js";

export type Registration = {
  kind: RegistrationKind;
  detail: string | undefined;
  owner: LiveEntry;
  at: number;
  /**
   * What the registration lives on: it ends when this is collected. Null for
   * timers and animation frames, which only end by running or being cleared.
   */
  target: WeakRef<object> | null;
};

const ledger = new Set<Registration>();

/** For tests: entries held, whether or not they are active. */
export const ledgerSize = (): number => ledger.size;

/**
 * Sweeps drop the entries whose target is gone, but they pause while the tab is
 * hidden, which can be for days. So the ledger also does it itself, whenever it
 * has doubled since the last time: seldom enough to cost next to nothing.
 */
const PRUNE_FROM = 1000;
let pruneAt = PRUNE_FROM;

function prune(): void {
  ledger.forEach((r) => {
    if (r.target !== null && r.target.deref() === undefined) ledger.delete(r);
  });
  pruneAt = Math.max(PRUNE_FROM, ledger.size * 2);
}

export function record(
  owner: LiveEntry,
  kind: RegistrationKind,
  target: object | null,
  detail?: string,
): Registration {
  const registration: Registration = {
    kind,
    detail,
    owner,
    at: Date.now(),
    target: target && new WeakRef(target),
  };
  if (ledger.size >= pruneAt) prune();
  ledger.add(registration);
  return registration;
}

export function release(registration: Registration): void {
  ledger.delete(registration);
}

/** `window`, `document`, `<div#menu>`, `WebSocket`: short, and holds nothing. */
export function describe(target: object): string {
  // It runs inside the app's own calls, so it must not throw, whatever the target
  // is. A form, for one, can have inputs named like any of these properties.
  try {
    if (target === window) return "window";
    if (target === document) return "document";
    if (target instanceof Element) {
      const id = Element.prototype.getAttribute.call(target, "id");
      return `<${target.tagName.toLowerCase()}${id ? `#${id}` : ""}>`;
    }
    return String(target.constructor?.name || "object");
  } catch {
    return "object";
  }
}

/**
 * Whether the registration can still run or hold anything. One on an element
 * outside the document can't by itself: it goes when the element does, so
 * whatever holds that element is the cause, not this.
 */
function isActive(r: Registration): boolean {
  if (r.target === null) return true;
  const target = r.target.deref();
  if (target === undefined) {
    ledger.delete(r);
    return false;
  }
  return !(target instanceof Node) || target.isConnected;
}

/** The owner and the components and hooks that called it, outermost first. */
function chain(owner: LiveEntry): LiveEntry[] {
  const out: LiveEntry[] = [];
  for (let e: LiveEntry | null = owner; e; e = e.parent) out.unshift(e);
  return out;
}

export const pathOf = (owner: LiveEntry): string =>
  chain(owner)
    .map((e) => e.componentName)
    .join(" › ");

function group(registrations: Registration[]): Retainer[] {
  const groups = new Map<string, Retainer>();
  registrations.forEach((r) => {
    const owner = pathOf(r.owner);
    const key = JSON.stringify([owner, r.kind, r.detail]);
    const existing = groups.get(key);
    if (existing) existing.count += 1;
    else {
      groups.set(key, {
        owner,
        kind: r.kind,
        ...(r.detail === undefined ? null : { detail: r.detail }),
        count: 1,
      });
    }
  });
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** Active registrations made by any of `entries`, or by hooks they called. */
export function retainersOf(entries: LiveEntry[]): Retainer[] {
  const wanted = new Set(entries);
  return group(
    [...ledger].filter(
      (r) => chain(r.owner).some((e) => wanted.has(e)) && isActive(r),
    ),
  );
}

/**
 * Whether an active registration outlived the component that made it, and every
 * component or hook above that: all were freed.
 *
 * Pending promises are left out: they hold nothing of the component (it was
 * freed) and do nothing until they settle.
 */
function isOrphan(r: Registration, now: number): boolean {
  const { owner } = r;
  if (r.kind === "promise" || r.kind === "await") return false;
  if (!isOverAge(owner, now)) return false;
  if (chain(owner).some((e) => e.ref.deref() !== undefined)) return false;
  if (r.target !== null) {
    // Its target may be garbage too, just not collected yet. The owner's
    // witness proves a major collection since the owner went stale, which
    // says nothing about a target registered on after that.
    syncWitness(owner, now);
    if (r.at > owner.unmountedAt! + _config.leakAgeMs) return false;
    if (!survivedGc(owner)) return false;
  }
  return true;
}

export function orphans(now: number): Map<string, Retainer[]> {
  // `isActive` first, for every entry: each sweep comes through here, and this
  // is what drops the entries whose target is gone. A component that stays
  // mounted would otherwise collect them for as long as it lives.
  const found = [...ledger].filter((r) => isActive(r) && isOrphan(r, now));
  const byComponent = new Map<string, Retainer[]>();
  group(found).forEach((row) => {
    const component = row.owner.split(" › ")[0];
    byComponent.set(component, [...(byComponent.get(component) ?? []), row]);
  });
  return byComponent;
}

export function registrations(): RegistrationRow[] {
  const now = Date.now();
  return [...ledger].filter(isActive).map((r) => ({
    owner: pathOf(r.owner),
    kind: r.kind,
    ...(r.detail === undefined ? null : { detail: r.detail }),
    ageSecs: Number(((now - r.at) / 1000).toFixed(1)),
    ownerState:
      r.owner.ref.deref() === undefined
        ? "freed"
        : r.owner.unmountedAt === null
          ? "mounted"
          : "unmounted",
  }));
}
