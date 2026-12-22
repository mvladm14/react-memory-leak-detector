// Whose code is running: the component or hook that a timer, listener, promise
// or observer registered right now belongs to.
//
// Injected code (lib/owner-source.js) wraps the body of every closure written
// inside a component or hook in `run`, so the closure runs as its component
// whoever calls it: React, the browser, a store. Code it calls, libraries
// included, inherits that owner, and the patched registration functions
// (patches.ts) wrap each callback to run as the owner that registered it. So
// ownership follows the work, not only the source code.
//
// `await` needs help from the injected code. It resumes a function straight
// from the engine, never through `Promise.prototype.then`, so no patch sees
// it. An async function is bracketed instead:
//
//   const frame = enter(marker);                  // runs as the component
//   resume(frame, await pause(frame, fetch(url)))  // owner off, then on again
//   leave(frame)                                  // at every way out
//
// A function that throws never reaches `leave`. Between jobs no code is
// running, so the owner must be null at the start of each one: a microtask
// queued by `enter` and `resume` makes sure.
//
// Owners are tracker entries, which hold the marker weakly. A callback that
// held the marker itself would keep its component in memory: a leak of our own.

import { ownerOf } from "./lifecycle.js";
import type { Frame, LiveEntry } from "./types.js";

let current: LiveEntry | null = null;
/** The component or hook whose render is calling a custom hook. */
let callingHook: LiveEntry | null = null;

export function currentOwner(): LiveEntry | null {
  return current;
}

export function runAs<T>(owner: LiveEntry, fn: () => T): T {
  const previous = current;
  current = owner;
  try {
    return fn();
  } finally {
    current = previous;
  }
}

export function run<T>(marker: object, fn: () => T): T {
  return runAs(ownerOf(marker), fn);
}

// Captured before anything patches it.
const nativeQueueMicrotask =
  typeof queueMicrotask === "function" ? queueMicrotask : null;
let resetQueued = false;

function resetAfterThisJob(): void {
  if (resetQueued || !nativeQueueMicrotask) return;
  resetQueued = true;
  nativeQueueMicrotask(() => {
    resetQueued = false;
    current = null;
    callingHook = null;
  });
}

export function enter(marker: object): Frame {
  const frame: Frame = { owner: ownerOf(marker), caller: current };
  current = frame.owner;
  resetAfterThisJob();
  return frame;
}

/** Back to the caller: at the first `await`, later ones were resumed by the engine. */
export function leave(frame: Frame): void {
  current = frame.caller;
  frame.caller = null;
}

export function resume(frame: Frame): void {
  current = frame.owner;
  resetAfterThisJob();
}

// Which component a hook belongs to. Injected code brackets every custom-hook
// call in a render with these, so a hook tracked in between has its caller as
// parent.

export function enterHook(marker: object): LiveEntry | null {
  const previous = callingHook;
  callingHook = ownerOf(marker);
  resetAfterThisJob();
  return previous;
}

export function exitHook(previous: LiveEntry | null): void {
  callingHook = previous;
}

export function parentFor(componentName: string): LiveEntry | null {
  if (/^use[A-Z]/.test(componentName)) return callingHook;
  // A component is called by React, not by a hook. One that is set here was
  // left behind by a hook that threw (to suspend, for one).
  callingHook = null;
  return null;
}
