/**
 * Code injected for attribution: telling the runtime whose code is running
 * (src/owner.ts). Shared by both engines.
 *
 * The marker is the same as without attribution. On top of it, every closure
 * written in a component runs as that component:
 *
 *   () => { body }        →  () => { return __heap_run(() => _heap_, () => { body }); }
 *
 *   async () => {         →  async () => {
 *     const r = await x;       const _heap_f_ = __heap_enter(() => _heap_);
 *     return r;                const r = __heap_resume(_heap_f_, await __heap_pause(_heap_f_, x));
 *   }                          return __heap_leave(_heap_f_, (r));
 *                              __heap_leave(_heap_f_);
 *                            }
 *
 *   useTick()             →  __heap_hooked(__heap_hook(() => _heap_), useTick())
 *
 * Why these shapes: the React Compiler must still compile the component, and
 * it skips it silently if it can't.
 *   - It doesn't support `try`/`finally`, so the owner can't be restored with
 *     one in the injected code. `__heap_run` does it, in the runtime.
 *   - It forbids passing a ref to a function that may run during render, which
 *     a closure may. Passing a function that returns the ref is fine.
 *   - It treats state as a dependency of whatever uses it, so a marker held in
 *     state would be missing from every `useCallback`'s list, and the compiler
 *     refuses that. Refs are exempt.
 *   - It doesn't support generators, so `await` can't be driven through one.
 *
 * Async functions are bracketed rather than wrapped, so they take exactly as
 * many microtasks as before.
 *
 * Left alone (they only capture the marker, as without attribution):
 * generators, class methods, functions with a directive (a `"use server"` or
 * `"worklet"` body is moved elsewhere), and functions with a `var` named like
 * a parameter, which an inner function would separate from it. And `useMemo`
 * factories: the compiler must see that the memoized value is theirs alone.
 * They run during render, where nothing should be registered; closures they
 * create run as the component like any other.
 */

/**
 * The helpers, one copy per instrumented file. Declarations, so they are
 * hoisted: in a circular import, a component can run before its module has.
 * They do nothing while the runtime, or its attribution, is missing.
 */
const HELPERS = [
  `function __heap_owner() { const t = typeof window !== "undefined" ? window.__heapTracker : undefined; return t ? t.owner : undefined; }`,
  `function __heap_run(ref, fn) { const o = __heap_owner(); return o ? o.run(ref().current, fn) : fn(); }`,
  `function __heap_enter(ref) { const o = __heap_owner(); return o ? o.enter(ref().current) : null; }`,
  `function __heap_pause(f, v) { const o = f && __heap_owner(); if (o) o.pause(f, v); return v; }`,
  `function __heap_resume(f, v) { const o = f && __heap_owner(); if (o) o.resume(f); return v; }`,
  `function __heap_leave(f, v) { const o = f && __heap_owner(); if (o) o.leave(f); return v; }`,
  `function __heap_hook(ref) { const o = __heap_owner(); return o ? o.enterHook(ref().current) : null; }`,
  `function __heap_hooked(p, v) { const o = __heap_owner(); if (o) o.exitHook(p); return v; }`,
].join(" ");

/** Whether `fn` is the factory of a `useMemo` call, in either engine's AST. */
function isMemoFactory(fn, parent) {
  if (!parent || parent.type !== "CallExpression" || parent.arguments[0] !== fn) {
    return false;
  }
  const { callee } = parent;
  const name = callee.type === "MemberExpression" ? callee.property : callee;
  return name.type === "Identifier" && name.name === "useMemo";
}

module.exports = { HELPERS, isMemoFactory };
