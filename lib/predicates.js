/**
 * Shared, engine-agnostic detection predicates for the heap-markers plugins.
 *
 * These are pure string/RegExp helpers with no dependency on any particular
 * AST library, so both the Babel engine (`babel-plugin.js`) and the Oxc engine
 * (`lib/engine-oxc.js`) can use the exact same rules for deciding what counts
 * as a component, a hook, or an instrumentable file. Keeping them in one place
 * ensures the two engines never drift apart.
 */

/** PascalCase identifier — the component-name convention. */
function isPascalCase(name) {
  return /^[A-Z]\w*$/.test(name);
}

/**
 * Custom hook — `use` followed by an uppercase letter (useEffect, useMyHook).
 * Excludes the bare identifier `use`.
 */
function isCustomHook(name) {
  return /^use[A-Z]/.test(name);
}

/**
 * Whether `callee` is a hook being called, in either engine's AST: `useThing()`,
 * or `React.useThing()` with `React` among `namesFromReact` (the names the file
 * imports from react). Other methods aren't hooks: `gl.useProgram()`.
 */
function isHookCallee(callee, namesFromReact) {
  if (callee.type === "Identifier") return isCustomHook(callee.name);
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    !callee.optional &&
    callee.object.type === "Identifier" &&
    namesFromReact.has(callee.object.name) &&
    callee.property.type === "Identifier" &&
    isCustomHook(callee.property.name)
  );
}

/**
 * Whether a function with a component's name is one. The marker needs hooks, so
 * instrumenting anything else would break it. Either of these proves it:
 *
 *   - It contains JSX, in a .jsx/.tsx file that imports react.
 *   - It calls a hook itself, which only components and hooks may: a component
 *     that renders nothing (`return null`) or only its children. In a file that
 *     doesn't import react, that must be a .jsx/.tsx file, since other libraries
 *     have functions named `useThing` too.
 *
 * `containsJSX` and `callsHook` are functions: each walks the component.
 */
function isComponentFunction({ reactFile, importsReact, containsJSX, callsHook }) {
  if (reactFile && importsReact && containsJSX()) return true;
  return (reactFile || importsReact) && callsHook();
}

/** A cheap test before parsing: whether a file could hold a component or hook. */
function mayUseReact(code) {
  return code.includes("react") || /\buse[A-Z]/.test(code);
}

/** True if `name` matches any RegExp in `excludeNames`. */
function isExcludedName(name, excludeNames) {
  return excludeNames.some((re) => re.test(name));
}

/**
 * A JSX/TSX file that satisfies the caller's `include` (the plugin-wide file
 * gate). See `isComponentFunction` for what that is needed for; hooks may live
 * in any JS/TS file.
 */
function isReactFile(filename, include) {
  const f = filename || "";
  return /\.[tj]sx$/.test(f) && include.test(f);
}

/** Any JS/TS/JSX/TSX file matching the caller's `include`. */
function isJSOrTSFile(filename, include) {
  return include.test(filename || "");
}

module.exports = {
  isPascalCase,
  isCustomHook,
  isHookCallee,
  isComponentFunction,
  mayUseReact,
  isExcludedName,
  isReactFile,
  isJSOrTSFile,
};
