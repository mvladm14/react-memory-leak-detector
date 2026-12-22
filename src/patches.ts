// Patches for the functions that register a callback with the browser.
//
// Each one does two things when a component's code calls it: it writes the
// registration into the ledger (ledger.ts), and it wraps the callback to run
// as that component (owner.ts), so what the callback registers is attributed
// too. Code no component owns goes straight to the native function.
//
// The page must not be able to tell. Arguments, `this`, return values, errors,
// listener de-duplication and removal all stay the native function's.
//
// Every wrapper is a function named `heapTrackerCallback`. In a heap snapshot it
// sits between the browser's timer or listener and the component's own callback,
// and the name says what it is. For the same reason, nothing here holds a
// callback or wrapper strongly: the snapshot would show this module as a
// retainer next to the real one.
//
// Not patched, on purpose: `queueMicrotask`, which React flushes updates in.
// Owning those would attribute one component's effects to whichever component
// called `setState`.

import { describe, record, release, type Registration } from "./ledger.js";
import { currentOwner, runAs } from "./owner.js";
import type { LiveEntry, RegistrationKind } from "./types.js";

type AnyFunction = (this: unknown, ...args: any[]) => any;
const globals = globalThis as unknown as Record<string, any>;

/** Replace `object[name]`, keeping the native's name and length. */
function replace(object: any, name: string, patched: AnyFunction): void {
  const native = object[name];
  Object.defineProperty(patched, "name", { value: native.name, configurable: true });
  Object.defineProperty(patched, "length", { value: native.length, configurable: true });
  object[name] = patched;
}

// ── Timers and frames ───────────────────────────────────────────────────────

function patchScheduler(
  schedulers: Array<{ name: RegistrationKind; repeats?: boolean }>,
  cancelers: string[],
): void {
  // One map per id space: clearTimeout also clears intervals, and vice versa.
  const active = new Map<unknown, Registration>();

  schedulers.forEach(({ name, repeats }) => {
    const native = globals[name];
    if (typeof native !== "function") return;
    replace(globals, name, function (...args) {
      const owner = currentOwner();
      const callback = args[0];
      if (!owner || typeof callback !== "function") {
        return native.apply(window, args);
      }
      const registration = record(owner, name, null);
      args[0] = function heapTrackerCallback(this: unknown, ...callbackArgs: unknown[]) {
        if (!repeats) {
          release(registration);
          active.delete(id);
        }
        return runAs(owner, () => callback.apply(this, callbackArgs));
      };
      const id = native.apply(window, args);
      active.set(id, registration);
      return id;
    });
  });

  cancelers.forEach((name) => {
    const native = globals[name];
    if (typeof native !== "function") return;
    replace(globals, name, function (...args) {
      // Ids are numbers, but the native functions also take "12".
      const id = typeof args[0] === "string" ? Number(args[0]) : args[0];
      const registration = active.get(id);
      if (registration) {
        release(registration);
        active.delete(id);
      }
      return native.apply(window, args);
    });
  });
}

// ── Event listeners ─────────────────────────────────────────────────────────

/**
 * One listener identity (callback, target, type, capture) a component added,
 * and the wrapper the browser holds in place of `callback`.
 *
 * Kept after the listener is removed, to use the same wrapper if it is added
 * again: the browser sees one function per callback, as without the patch. (Or a
 * new one, if nobody has the old one any more and could tell.)
 */
type Slot = {
  type: string;
  capture: boolean;
  wrapper: WeakRef<AnyFunction> | null;
  /** Whether the browser has it now, and if so, how it was added. */
  active: boolean;
  once: boolean;
  owner: LiveEntry | null;
  registration: Registration | null;
  /** Stop listening for the abort of the `signal` it was added with. */
  forgetSignal: (() => void) | null;
};

// callback → target → slots. Both weak: a listener dies with either.
const slots = new WeakMap<object, WeakMap<object, Slot[]>>();

function deactivate(slot: Slot): void {
  slot.active = false;
  if (slot.registration) release(slot.registration);
  slot.registration = null;
  slot.forgetSignal?.();
  slot.forgetSignal = null;
}

function createWrapper(slot: Slot, callback: object): AnyFunction {
  const wrapper = function heapTrackerCallback(this: unknown, event: Event) {
    // The browser has removed it already.
    if (slot.once) deactivate(slot);
    const call = () =>
      typeof callback === "function"
        ? callback.call(this, event)
        : (callback as EventListenerObject).handleEvent(event);
    return slot.owner ? runAs(slot.owner, call) : call();
  };
  slot.wrapper = new WeakRef<AnyFunction>(wrapper);
  return wrapper;
}

function patchListeners(): void {
  const proto = EventTarget.prototype as any;
  const nativeAdd: AnyFunction = proto.addEventListener;
  const nativeRemove: AnyFunction = proto.removeEventListener;

  const isObject = (o: unknown): o is Record<string, any> =>
    typeof o === "object" && o !== null;
  // Listeners are the same listener if type, callback and capture are.
  const captureOf = (options: unknown): boolean =>
    isObject(options) ? !!options.capture : !!options;
  const find = (callback: object, target: object, type: string, capture: boolean) =>
    slots
      .get(callback)
      ?.get(target)
      ?.find((s) => s.type === type && s.capture === capture);

  replace(proto, "addEventListener", function (this: any, ...args) {
    const target = this ?? window;
    const callback = args[1];
    const owner = currentOwner();
    if (
      !(typeof callback === "function" || isObject(callback)) ||
      (!owner && !slots.has(callback))
    ) {
      return nativeAdd.apply(target, args);
    }

    const type = String(args[0]);
    const options = args[2];
    const capture = captureOf(options);
    let slot = find(callback, target, type, capture);
    if (!slot && !owner) return nativeAdd.apply(target, args);
    let wrapper = slot?.wrapper?.deref();
    if (slot?.active && wrapper) {
      // Already added: hand the browser the same function, which it ignores.
      args[1] = wrapper;
      return nativeAdd.apply(target, args);
    }

    const signal = (isObject(options) && options.signal) || null;
    // The browser ignores this one, or throws if it isn't a signal.
    if (signal && (!(signal instanceof AbortSignal) || signal.aborted)) {
      return nativeAdd.apply(target, args);
    }

    if (!slot) {
      slot = {
        type,
        capture,
        wrapper: null,
        active: false,
        once: false,
        owner: null,
        registration: null,
        forgetSignal: null,
      };
      // The same callback may be there unwrapped, added before the runtime
      // loaded or by code no component owns. Adding the wrapper next to it
      // would call it twice.
      nativeRemove.call(target, type, callback, capture);
      let byTarget = slots.get(callback);
      if (!byTarget) slots.set(callback, (byTarget = new WeakMap()));
      const siblings = byTarget.get(target);
      if (siblings) siblings.push(slot);
      else byTarget.set(target, [slot]);
    }
    wrapper ??= createWrapper(slot, callback);
    args[1] = wrapper;
    nativeAdd.apply(target, args);

    slot.active = true;
    slot.once = isObject(options) && !!options.once;
    slot.owner = owner;
    slot.registration =
      owner &&
      record(owner, "addEventListener", target, `"${type}" on ${describe(target)}`);
    if (signal) {
      // Weak, or a long-lived signal would hold the callback, and with it the
      // component, longer than the browser does.
      const ref = new WeakRef(slot);
      const onAbort = () => {
        const aborted = ref.deref();
        if (aborted) deactivate(aborted);
      };
      nativeAdd.call(signal, "abort", onAbort, { once: true });
      slot.forgetSignal = () => nativeRemove.call(signal, "abort", onAbort);
    }
  });

  replace(proto, "removeEventListener", function (this: any, ...args) {
    const target = this ?? window;
    const callback = args[1];
    if (
      (typeof callback === "function" || isObject(callback)) &&
      slots.has(callback)
    ) {
      const slot = find(callback, target, String(args[0]), captureOf(args[2]));
      if (slot) {
        deactivate(slot);
        args[1] = slot.wrapper?.deref() ?? callback;
      }
    }
    return nativeRemove.apply(target, args);
  });
}

// ── Promises ────────────────────────────────────────────────────────────────

const nativeThen = Promise.prototype.then;

function patchPromises(): void {
  // `catch` and `finally` call `then`, so this covers them.
  replace(Promise.prototype, "then", function (this: any, ...args) {
    const owner = currentOwner();
    if (!owner || !args.some((a) => typeof a === "function")) {
      return nativeThen.apply(this, args as any);
    }
    let registration: Registration | null = null;
    const [onFulfilled, onRejected] = args.map((handler) =>
      typeof handler === "function"
        ? function heapTrackerCallback(value: unknown) {
            if (registration) release(registration);
            return runAs(owner, () => handler(value));
          }
        : handler,
    );
    // The target is the reaction itself, which the promise drops once it
    // settles. That covers a promise that settles the way we have no handler
    // for, without adding one.
    registration = record(
      owner,
      "promise",
      typeof onFulfilled === "function" ? onFulfilled : onRejected,
    );
    return nativeThen.call(this, onFulfilled, onRejected);
  });
}

/** Note that `owner` is about to `await` this value. */
export function recordAwait(owner: LiveEntry, value: unknown): void {
  if (!(value instanceof Promise) || value.constructor !== Promise) return;
  const registration = record(owner, "await", value);
  const settled = () => release(registration);
  // `await` is about to handle the rejection as well, so this hides none.
  nativeThen.call(value, settled, settled);
}

// ── Observers ───────────────────────────────────────────────────────────────

type Observed = { target: WeakRef<object>; registration: Registration };

function patchObserver(name: RegistrationKind): void {
  const Native = globals[name];
  if (typeof Native !== "function") return;

  // A Proxy, so `instanceof`, subclasses and statics keep working.
  globals[name] = new Proxy(Native, {
    construct(target, args, newTarget) {
      const owner = currentOwner();
      const callback = args[0];
      const wrapped =
        owner && typeof callback === "function"
          ? [
              function heapTrackerCallback(this: unknown, ...callbackArgs: unknown[]) {
                return runAs(owner, () => callback.apply(this, callbackArgs));
              },
              ...args.slice(1),
            ]
          : args;
      return Reflect.construct(target, wrapped, newTarget);
    },
  });

  // Recorded per `observe()`, not per observer: libraries share one observer
  // between components, and each is responsible for its own element only.
  const observed = new WeakMap<object, Observed[]>();
  const proto = Native.prototype;
  const { observe, unobserve, disconnect } = proto;

  replace(proto, "observe", function (this: any, ...args) {
    const result = observe.apply(this, args);
    const owner = currentOwner();
    if (!owner) return result;
    // PerformanceObserver observes entry types; it lives until disconnected.
    const hasTarget = name !== "PerformanceObserver";
    const target: object = hasTarget ? args[0] : this;
    let list = observed.get(this);
    if (!list) observed.set(this, (list = []));
    if (!list.some((o) => o.target.deref() === target)) {
      list.push({
        target: new WeakRef(target),
        registration: record(
          owner,
          name,
          target,
          hasTarget ? `on ${describe(target)}` : undefined,
        ),
      });
    }
    return result;
  });

  const end = (observer: object, ended: (o: Observed) => boolean) => {
    const list = observed.get(observer);
    if (!list) return;
    list.filter(ended).forEach((o) => release(o.registration));
    observed.set(observer, list.filter((o) => !ended(o)));
  };
  if (unobserve) {
    replace(proto, "unobserve", function (this: any, ...args) {
      end(this, (o) => o.target.deref() === args[0]);
      return unobserve.apply(this, args);
    });
  }
  replace(proto, "disconnect", function (this: any, ...args) {
    end(this, () => true);
    return disconnect.apply(this, args);
  });
}

export function installPatches(): void {
  patchScheduler(
    [{ name: "setTimeout" }, { name: "setInterval", repeats: true }],
    ["clearTimeout", "clearInterval"],
  );
  patchScheduler([{ name: "requestAnimationFrame" }], ["cancelAnimationFrame"]);
  patchScheduler([{ name: "requestIdleCallback" }], ["cancelIdleCallback"]);
  patchListeners();
  patchPromises();
  patchObserver("IntersectionObserver");
  patchObserver("ResizeObserver");
  patchObserver("MutationObserver");
  patchObserver("PerformanceObserver");
}
