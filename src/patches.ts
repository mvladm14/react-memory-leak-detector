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
// A heap snapshot must show what is reported. Every wrapper is a function named
// `heapTrackerCallback`, between the browser's timer or listener and the
// component's own callback, and carries an object named after the registration,
// such as `Card$setInterval` (see `nameInSnapshot`). Nothing else here holds a
// callback or wrapper strongly: the snapshot would show this module as a retainer
// next to the real one.
//
// Not patched, on purpose: `queueMicrotask`, which React flushes updates in.
// Owning those would attribute one component's effects to whichever component
// called `setState`.

import { describe, pathOf, record, release, type Registration } from "./ledger.js";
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

/**
 * Make a registration findable in a heap snapshot by its owner's name, like a
 * marker is (`Card$Heap`). A registration can outlive its component, and then
 * nothing else in the snapshot has that name.
 *
 * Only the wrapper may hold the object: it is then there exactly as long as the
 * browser holds the wrapper, and its retainers are what the browser holds it by.
 */
const snapshotObject = (
  owner: LiveEntry,
  kind: RegistrationKind,
  callback?: unknown,
): object => ({
  [Symbol.toStringTag]: `${pathOf(owner)}$${kind}`,
  // The wrapper holds it anyway. Here, the snapshot links to its source.
  callback,
});

function nameInSnapshot(
  wrapper: AnyFunction & { registration?: object },
  owner: LiveEntry | null,
  kind: RegistrationKind,
  callback?: unknown,
): void {
  wrapper.registration = owner ? snapshotObject(owner, kind, callback) : undefined;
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
      nameInSnapshot(args[0], owner, name, callback);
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
    nameInSnapshot(wrapper, owner, "addEventListener", callback);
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
    const reaction = typeof onFulfilled === "function" ? onFulfilled : onRejected;
    registration = record(owner, "promise", reaction);
    nameInSnapshot(reaction, owner, "promise", args.find((a) => typeof a === "function"));
    return nativeThen.call(this, onFulfilled, onRejected);
  });
}

/** Note that `owner` is about to `await` this value. */
export function recordAwait(owner: LiveEntry, value: unknown): void {
  if (!(value instanceof Promise) || value.constructor !== Promise) return;
  const registration = record(owner, "await", value);
  const settled = function heapTrackerCallback() {
    release(registration);
  };
  nameInSnapshot(settled, owner, "await");
  // `await` is about to handle the rejection as well, so this hides none.
  nativeThen.call(value, settled, settled);
}

// ── Observers ───────────────────────────────────────────────────────────────

type Observed = {
  target: WeakRef<object>;
  registration: Registration;
  /** Its object in `ObserverWrapper.registrations`. */
  snapshot: WeakRef<object>;
};

/** Stands in for an observer's callback; `registrations` as `registration` above. */
type ObserverWrapper = AnyFunction & { registrations?: object[] };

function patchObserver(name: RegistrationKind): void {
  const Native = globals[name];
  if (typeof Native !== "function") return;

  const wrappers = new WeakMap<object, WeakRef<ObserverWrapper>>();

  // A Proxy, so `instanceof`, subclasses and statics keep working.
  globals[name] = new Proxy(Native, {
    construct(target, args, newTarget) {
      const owner = currentOwner();
      const callback = args[0];
      if (typeof callback !== "function") {
        return Reflect.construct(target, args, newTarget);
      }
      // Also when no component owns the observer: one may use it later.
      const wrapper: ObserverWrapper = function heapTrackerCallback(...callbackArgs) {
        const call = () => callback.apply(this, callbackArgs);
        return owner ? runAs(owner, call) : call();
      };
      const observer = Reflect.construct(target, [wrapper, ...args.slice(1)], newTarget);
      wrappers.set(observer, new WeakRef(wrapper));
      return observer;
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
      const snapshot = snapshotObject(owner, name);
      const wrapper = wrappers.get(this)?.deref();
      if (wrapper) wrapper.registrations = [...(wrapper.registrations ?? []), snapshot];
      list.push({
        snapshot: new WeakRef(snapshot),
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
    const over = list.filter(ended);
    over.forEach((o) => release(o.registration));
    observed.set(observer, list.filter((o) => !ended(o)));
    const wrapper = wrappers.get(observer)?.deref();
    if (wrapper) {
      const gone = over.map((o) => o.snapshot.deref());
      wrapper.registrations = wrapper.registrations?.filter((r) => !gone.includes(r));
    }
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
