/**
 * Babel plugin: babel-plugin-heap-markers
 *
 * Automatically injects a named marker instance into React functional components
 * so they become identifiable in Chrome DevTools heap snapshots.
 *
 * How it works:
 * 1. At the top of each component body, injects a useRef-held marker that
 *    survives across renders (one per component instance, not per render —
 *    otherwise the unmount effect's `[]` deps would only ever track
 *    render-1's marker and miss leaks anchored to later-render closures):
 *      const _heap_ = __heap_useRef(null);
 *      if (_heap_.current === null) {
 *        const _heap_m_ = { [Symbol.toStringTag]: "ComponentName$Heap" };
 *        _heap_.current = _heap_m_;
 *        window.__heapTracker?.track(_heap_m_, "ComponentName");
 *      }
 *    `_heap_` is the ref; the render body never reads `.current` beyond
 *    that check, which keeps the React Compiler willing to compile it (see
 *    injectMarkerVariable). The marker is named by its `Symbol.toStringTag`,
 *    a string literal, so the name survives minification.
 *
 * 2. Into every nested closure (arrows, function expressions), injects:
 *      _heap_ && 0;
 *    This forces V8 to capture _heap_ (the ref, which holds the marker) in
 *    the closure's scope chain.
 *    (We use `_heap_ && 0` instead of `void _heap_` because esbuild
 *    strips void expressions as dead code.)
 *    Closures in the component's/hook's OWN parameter list (default values
 *    such as `{ onSelect = () => {} }`) are left alone: parameter
 *    expressions get their own environment and can't see the body's
 *    `const _heap_`, so capturing there would throw ReferenceError.
 *
 * If a closure leaks (e.g., useEffect without cleanup), the closure retains
 * _heap_, which retains the ComponentName$Heap instance. In heap snapshots:
 * - Search for "ComponentName$Heap" to find the leaked component
 * - Check "Retainers" to see the ACTUAL closure causing the leak
 *
 * Targets:
 * - Named function declarations:   function MyComponent() { ... }
 * - Const arrow functions:          const MyComponent = () => { ... }
 * - Const function expressions:     const MyComponent = function() { ... }
 * - memo-wrapped:                   const MyComponent = memo(() => { ... })
 * - forwardRef-wrapped:             const MyComponent = forwardRef((props, ref) => { ... })
 * - Custom hooks (any file):        function useMyHook() { ... }
 * - Custom hooks (arrow):           const useMyHook = () => { ... }
 *
 * Components: PascalCase names, and proof: JSX in a .tsx/.jsx file, or a hook
 * call in the component's own code (it may render nothing). The exact rule is
 * `isComponentFunction` in lib/predicates.js.
 * Hooks: use* prefix, in any .ts/.tsx/.js/.jsx file that imports react.
 *
 * Strategy:
 * Instead of using a nested bodyPath.traverse() (which can silently fail in
 * Babel's visitor context), this plugin uses Babel's normal visitor pattern:
 * - Phase 1: FunctionDeclaration/VariableDeclarator visitors detect components,
 *   inject the marker, and register the component function node in a WeakSet.
 * - Phase 2: ArrowFunctionExpression/FunctionExpression visitors run on EVERY
 *   nested function. They check if _heap_ exists in the parent scope chain
 *   and inject `_heap_ && 0` if so. Component-level functions and our own
 *   effect closures are skipped via WeakSets.
 */
/**
 * Plugin options:
 *   include                  — RegExp matched against the file path. Files not
 *                              matching are skipped entirely.
 *                              Default: /\.[tj]sx?$/ (JS/TS/JSX/TSX).
 *   excludeNames             — Array of RegExp matched against the component
 *                              or hook identifier. A match skips ALL
 *                              instrumentation for that one function.
 *                              Default: [].
 *   excludeUnmountTracking   — Array of RegExp matched against the identifier.
 *                              A match keeps the $Heap marker + track() call
 *                              (still searchable in heap snapshots) but skips
 *                              the synthetic useEffect that drives live
 *                              detection. Use this for components managed by
 *                              <Activity mode="hidden">, where cleanup fires
 *                              while the fiber is still alive — otherwise the
 *                              tracker would false-positive.
 *                              Default: [].
 *   trackHooks               — When false, custom hooks (use* names) are NOT
 *                              instrumented; only components are.
 *                              Default: true.
 *   skipServerComponents     — When true, files that don't begin with the
 *                              "use client" directive are skipped entirely.
 *                              Needed in React Server Components projects:
 *                              server components can't call useEffect, so
 *                              injecting it would crash at module-load time.
 *                              Default: false.
 *   attribution              — Record which component or hook registered each
 *                              timer, listener, promise and observer, so a
 *                              leak is reported with its likely cause. Changes
 *                              the injected code: see lib/owner-source.js.
 *                              Default: true in Babel's "development"
 *                              environment, false in any other.
 *   logging, leakAgeMs, suspectThreshold, sweepIntervalMs, warnCooldownMs
 *                            — Runtime options (see README). Those that differ
 *                              from the defaults are injected into instrumented
 *                              files and applied by the first one that runs.
 *                              `window.__heapTrackerOptions` and `configure()`
 *                              override them.
 *
 * Components additionally require JSX or a hook call in the body — that's
 * structural, not a config option.
 */
const {
  isPascalCase,
  isCustomHook,
  isHookCallee,
  isComponentFunction,
  isExcludedName: isExcludedNameShared,
  isReactFile: isReactFileShared,
  isJSOrTSFile: isJSOrTSFileShared,
} = require("./lib/predicates");
const { runtimeOptionsOf } = require("./lib/runtime-options");
const { HELPERS, isMemoFactory } = require("./lib/owner-source");

module.exports = function babelPluginHeapMarkers(api, options = {}) {
  const { types: t, template } = api;
  const {
    include = /\.[tj]sx?$/,
    excludeNames = [],
    excludeUnmountTracking = [],
    trackHooks = true,
    skipServerComponents = false,
    // Internal: off for the Vite plugin and the Next.js wrapper, which deliver
    // the runtime options themselves (lib/runtime-options.js).
    injectRuntimeOptions = true,
    // Development only. The Vite plugin and the Next.js wrapper say so
    // themselves; here it is Babel's environment (BABEL_ENV, then NODE_ENV).
    attribution = typeof api.env === "function" && api.env("development"),
  } = options;

  // Track function nodes that ARE components or hooks (don't inject _heap_ && 0 into them)
  const instrumentedFunctions = new WeakSet();
  // Track closures WE injected (the synthetic unmount effect's arrows). Phase 2
  // must skip them: they already reference _heap_ via markMounted/markUnmounted,
  // and because they're inserted via unshiftContainer during Phase 1 the
  // traversal re-queues them, so leaving them in scope injected `_heap_ && 0`
  // twice. The Oxc engine never sees these nodes (it splices the effect as
  // text), so skipping them keeps the two engines' output at parity.
  const syntheticClosures = new WeakSet();
  // Track closures Phase 2 has ALREADY injected `_heap_ && 0` into, plus the
  // block bodies that now hold the capture. Babel re-queues a subtree whenever
  // another plugin replaces an ancestor node in the same pass — e.g.
  // @babel/preset-react turning `<button onClick={() => ...}>` into a
  // createElement() call — so the same closure node can reach our visitor a
  // second time. Without this guard it would get a second capture statement.
  // Parse-only setups (the Vite engine, the unit tests) never re-visit, which
  // is why the duplicate only showed up in webpack/Next/babel-jest pipelines.
  // The body block is tracked too so a later arrow→function conversion
  // (preset-env with old targets) that reuses the block stays deduplicated.
  const capturedClosures = new WeakSet();
  // The BlockStatements that received a marker, i.e. the blocks that declare
  // `const _heap_`. Phase 2 captures a closure iff it sits lexically inside one
  // of these blocks (and no instrumented function node comes first on the way
  // up). That is exactly where `_heap_` is in scope, so it is the one rule
  // that stays correct whatever other plugins do in the same pass:
  //   • closures in an instrumented function's OWN parameter list (default
  //     values such as `{ onSelect = () => {} }`) are outside the block —
  //     parameter expressions get their own environment and can't see body
  //     vars, so a capture there would throw ReferenceError;
  //   • when @babel/preset-env lowers default params into the body, the
  //     lowered closures land inside this block but BEFORE the `const _heap_`
  //     declaration (see markerDeclarations): they stay uncaptured, like the
  //     params they came from. In the body-shadows-a-param-name case the
  //     transform instead wraps the original block in an IIFE and puts the
  //     lowered defaults outside it: the block object is reused as the IIFE
  //     body, so the rule still holds;
  //   • it doesn't depend on node identity or tags on the closure itself,
  //     which transforms like destructuring (cloneNode), shorthand-properties,
  //     classes and async-to-generator do not preserve.
  const markerBlocks = new WeakSet();
  // The `const _heap_ = …` declarations themselves. A closure in a statement
  // that precedes its block's declaration is not captured: preset-env puts
  // lowered default params there, and a default invoked while the params are
  // evaluated (`{ items = list.map((x) => x) }`) would read `_heap_` in its
  // temporal dead zone and throw. (With targets that lower params but keep
  // `const`, e.g. Edge 15.)
  const markerDeclarations = new WeakSet();

  // Detection predicates are shared with the Oxc engine via ./lib/predicates so
  // the two engines can't drift. The file-gate helpers close over this plugin's
  // `include`/`excludeNames`, keeping their call sites single-argument.
  const isExcludedName = (name) => isExcludedNameShared(name, excludeNames);
  const isReactFile = (filename) => isReactFileShared(filename, include);
  const isJSOrTSFile = (filename) => isJSOrTSFileShared(filename, include);

  function isExcludedFromUnmountTracking(name) {
    return excludeUnmountTracking.some((re) => re.test(name));
  }

  function containsJSX(nodePath) {
    let found = false;
    nodePath.traverse({
      JSXElement(path) {
        found = true;
        path.stop();
      },
      JSXFragment(path) {
        found = true;
        path.stop();
      },
    });
    return found;
  }

  /** True if the function calls a hook itself, not in a function inside it. */
  function callsHook(fnPath, namesFromReact) {
    const isHookCall = (node) =>
      t.isCallExpression(node) && isHookCallee(node.callee, namesFromReact);
    const body = fnPath.get("body");
    // `traverse` visits what is inside a node, not the node: `() => useThing()`.
    if (isHookCall(body.node)) return true;
    if (body.isFunction()) return false;
    let found = false;
    body.traverse({
      Function(path) {
        path.skip();
      },
      CallExpression(path) {
        if (!isHookCall(path.node)) return;
        found = true;
        path.stop();
      },
    });
    return found;
  }

  /** Whether a function with a component's name is one (lib/predicates.js). */
  const isComponent = (fnPath, state) =>
    isJSOrTSFile(state.filename) &&
    isComponentFunction({
      reactFile: isReactFile(state.filename),
      importsReact: state.fileImportsReact,
      containsJSX: () => containsJSX(fnPath),
      callsHook: () => callsHook(fnPath, state.namesFromReact),
    });

  /**
   * Resolves the inner function path from a variable initializer.
   * Handles direct arrow/function expressions and common wrappers
   * like memo() and forwardRef().
   */
  function resolveComponentFunction(initPath) {
    if (
      initPath.isArrowFunctionExpression() ||
      initPath.isFunctionExpression()
    ) {
      return initPath;
    }

    // Handle memo(() => {}), forwardRef(() => {}),
    // React.memo(() => {}), React.forwardRef(() => {})
    if (initPath.isCallExpression()) {
      const callee = initPath.get("callee");
      let calleeName = null;

      if (callee.isIdentifier()) {
        calleeName = callee.node.name;
      } else if (
        callee.isMemberExpression() &&
        callee.get("property").isIdentifier()
      ) {
        calleeName = callee.get("property").node.name;
      }

      if (calleeName === "memo" || calleeName === "forwardRef") {
        const args = initPath.get("arguments");
        if (args.length > 0) {
          const firstArg = args[0];
          if (
            firstArg.isArrowFunctionExpression() ||
            firstArg.isFunctionExpression()
          ) {
            return firstArg;
          }
          // Handle memo(forwardRef(() => {}))
          if (firstArg.isCallExpression()) {
            return resolveComponentFunction(firstArg);
          }
        }
      }
    }

    return null;
  }

  /**
   * Ensures the function has a block body (converts expression arrows).
   * Returns the block body path.
   */
  function ensureBlockBody(fnPath) {
    const body = fnPath.get("body");
    if (!body.isBlockStatement()) {
      // Arrow with expression body: () => <div />
      // Convert to: () => { return <div />; }
      body.replaceWith(t.blockStatement([t.returnStatement(body.node)]));
    }
    return fnPath.get("body");
  }

  // Local aliases we import from React under renamed names so they can't
  // collide with anything a user might define in the same file.
  const USE_EFFECT_ALIAS = "__heap_useEffect";
  const USE_REF_ALIAS = "__heap_useRef";

  /**
   * Builds: window.__heapTracker && window.__heapTracker.<method>(...args)
   */
  function buildTrackerMemberCall(method, args) {
    return t.expressionStatement(
      t.logicalExpression(
        "&&",
        t.binaryExpression(
          "!==",
          t.unaryExpression("typeof", t.identifier("window"), true),
          t.stringLiteral("undefined")
        ),
        t.logicalExpression(
          "&&",
          t.memberExpression(
            t.identifier("window"),
            t.identifier("__heapTracker")
          ),
          t.callExpression(
            t.memberExpression(
              t.memberExpression(
                t.identifier("window"),
                t.identifier("__heapTracker")
              ),
              t.identifier(method)
            ),
            args
          )
        )
      )
    );
  }

  /**
   * Builds the unmount-detection useEffect:
   *
   *   __heap_useEffect(() => {
   *     window.__heapTracker && window.__heapTracker.markMounted(_heap_.current);
   *     return () => {
   *       window.__heapTracker && window.__heapTracker.markUnmounted(_heap_.current);
   *     };
   *   }, []);
   *
   * The marker is read from the ref inside the effect and its cleanup (reading
   * a ref there is fine for the React Compiler; during render it is not). The
   * ref never changes after the lazy init, so both reads see the same marker.
   * Reading it directly rather than through a `const` in the effect keeps the
   * cleanup from capturing a new variable, which would cost an extra closure
   * context per mounted instance.
   *
   * StrictMode double-invokes effects; the tracker handles that with a mount
   * counter, so we don't need any extra guards here.
   */
  function buildUnmountEffect() {
    const marker = () =>
      t.memberExpression(t.identifier("_heap_"), t.identifier("current"));
    const cleanup = t.arrowFunctionExpression(
      [],
      t.blockStatement([buildTrackerMemberCall("markUnmounted", [marker()])])
    );
    const effectBody = t.arrowFunctionExpression(
      [],
      t.blockStatement([
        buildTrackerMemberCall("markMounted", [marker()]),
        t.returnStatement(cleanup),
      ])
    );
    // These are our own closures — keep Phase 2 from injecting `_heap_ && 0`
    // into them (they already capture _heap_, and re-queued traversal would
    // otherwise inject it twice). See syntheticClosures above.
    syntheticClosures.add(effectBody);
    syntheticClosures.add(cleanup);
    return t.expressionStatement(
      t.callExpression(t.identifier(USE_EFFECT_ALIAS), [
        effectBody,
        t.arrayExpression([]),
      ])
    );
  }

  /**
   * Injects a heap marker declaration at the top of the component body,
   * plus the live-tracker registration and (unless opted out) an
   * unmount-detecting useEffect.
   *
   * The marker is held in a useRef: it's created once on first render and
   * reused on every subsequent render. Without this, a marker created in the
   * render body would be new every render and only render-1's marker would
   * receive markMounted/markUnmounted (the effect has `[]` deps), so leaks
   * from later renders' closures would never trigger a live warning.
   *
   * Generates:
   *   const _heap_ = __heap_useRef(null);
   *   if (_heap_.current === null) {
   *     const _heap_m_ = { [Symbol.toStringTag]: "ComponentName$Heap" };
   *     _heap_.current = _heap_m_;
   *     typeof window !== "undefined" && window.__heapTracker
   *       && window.__heapTracker.track(_heap_m_, "ComponentName");
   *   }
   *   __heap_useEffect(() => {
   *     … markMounted(_heap_.current);
   *     return () => … markUnmounted(_heap_.current);
   *   }, []);
   *
   * `_heap_` is the ref, not the marker: nested closures capture the ref
   * (`_heap_ && 0`), which holds the marker, so a leaked closure still keeps
   * `ComponentName$Heap` reachable. The render body never reads
   * `_heap_.current` outside the lazy-initialization check. That, and `const`
   * instead of `var`, is what the React Compiler requires: it refuses to
   * compile a function that declares `var` ("Handle var kinds in
   * VariableDeclaration") or reads `ref.current` during render ("Cannot access
   * refs during render"), and it skips such functions silently. With the Vite
   * plugin and the Next.js wrapper, our transform runs before the compiler, so
   * an earlier version of this marker (which read the ref into a `var _heap_`)
   * left every instrumented component uncompiled in dev. The
   * `if (ref.current === null) ref.current = …` form is the lazy
   * initialization the compiler explicitly allows.
   *
   * The marker is a plain object named by its `Symbol.toStringTag`: V8 heap
   * snapshots list it as `ComponentName$Heap`, and the runtime reads the tag
   * to name instances it adopts. Unlike a constructor name, the string
   * literal survives minification.
   */
  function injectMarkerVariable(bodyPath, componentName, state) {
    if (attribution) bracketHookCalls(bodyPath, state);
    // Signal to wrappers (e.g. the Vite plugin) that this file was actually
    // instrumented, so they can skip re-emitting untouched files.
    // eslint-disable-next-line no-param-reassign
    state.file.metadata.heapMarkers = true;
    const markerName = `${componentName}$Heap`;

    // { [Symbol.toStringTag]: "ComponentName$Heap" }
    const markerExpr = t.objectExpression([
      t.objectProperty(
        t.memberExpression(t.identifier("Symbol"), t.identifier("toStringTag")),
        t.stringLiteral(markerName),
        true // computed
      ),
    ]);

    // const _heap_ = __heap_useRef(null);
    const heapDeclaration = t.variableDeclaration("const", [
      t.variableDeclarator(
        t.identifier("_heap_"),
        t.callExpression(t.identifier(USE_REF_ALIAS), [t.nullLiteral()])
      ),
    ]);

    const refCurrent = () =>
      t.memberExpression(t.identifier("_heap_"), t.identifier("current"));

    // if (_heap_.current === null) {
    //   const _heap_m_ = { [Symbol.toStringTag]: "ComponentName$Heap" };
    //   _heap_.current = _heap_m_;
    //   typeof window !== "undefined" && window.__heapTracker
    //     && window.__heapTracker.track(_heap_m_, "ComponentName");
    // }
    const initBlock = t.ifStatement(
      t.binaryExpression("===", refCurrent(), t.nullLiteral()),
      t.blockStatement([
        t.variableDeclaration("const", [
          t.variableDeclarator(
            t.identifier("_heap_m_"),
            markerExpr
          ),
        ]),
        t.expressionStatement(
          t.assignmentExpression("=", refCurrent(), t.identifier("_heap_m_"))
        ),
        buildTrackerMemberCall("track", [
          t.identifier("_heap_m_"),
          t.stringLiteral(componentName),
        ]),
      ])
    );

    markerDeclarations.add(heapDeclaration);
    const statements = [heapDeclaration, initBlock];
    // eslint-disable-next-line no-param-reassign
    state.needsHeapUseRefImport = true;

    // Skip the lifecycle effect for components opted out via
    // excludeUnmountTracking (e.g. those managed by <Activity mode="hidden">,
    // whose cleanup fires while the fiber is still alive — would cause false
    // positives). The marker + track() still happen, so the component remains
    // searchable in heap snapshots.
    if (!isExcludedFromUnmountTracking(componentName)) {
      statements.push(buildUnmountEffect());
      // eslint-disable-next-line no-param-reassign
      state.needsHeapUseEffectImport = true;
    }

    // Prepend at the top of the component body
    bodyPath.unshiftContainer("body", statements);
    markerBlocks.add(bodyPath.node);
  }

  /** `_heap_*(args)` */
  const helper = (name, ...args) =>
    t.callExpression(
      t.identifier(`__heap_${name}`),
      args.map((a) => (typeof a === "string" ? t.identifier(a) : a))
    );

  /**
   * The paths matching `types` in a function's own code, i.e. not in functions
   * nested in it. Innermost first, so replacing one keeps the next one valid.
   */
  function ownNodes(bodyPath, types) {
    const found = [];
    const collect = (path) => {
      found.push(path);
    };
    const visitor = { Function: (path) => path.skip() };
    types.forEach((type) => {
      visitor[type] = collect;
    });
    bodyPath.traverse(visitor);
    return found.reverse();
  }

  /** A function returning the marker's ref: what the helpers take. */
  const markerRef = () => {
    const ref = t.arrowFunctionExpression([], t.identifier("_heap_"));
    syntheticClosures.add(ref);
    return ref;
  };

  /** Brackets a component's custom-hook calls (lib/owner-source.js). */
  function bracketHookCalls(bodyPath, state) {
    ownNodes(bodyPath, ["CallExpression"]).forEach((callPath) => {
      const { callee } = callPath.node;
      if (
        t.isIdentifier(callee) &&
        isCustomHook(callee.name) &&
        // Hooks React ships aren't instrumented: nothing needs their caller.
        !state.namesFromReact.has(callee.name)
      ) {
        callPath.replaceWith(
          helper("hooked", helper("hook", markerRef()), callPath.node)
        );
      }
    });
  }

  /** Whether a `var` in the function's own scope is named like a parameter. */
  function redeclaresParam(fnPath) {
    const params = new Set(
      fnPath.node.params.flatMap((p) => Object.keys(t.getBindingIdentifiers(p)))
    );
    return (
      params.size > 0 &&
      ownNodes(fnPath.get("body"), ["VariableDeclaration"]).some(
        ({ node }) =>
          node.kind === "var" &&
          Object.keys(t.getBindingIdentifiers(node)).some((n) => params.has(n))
      )
    );
  }

  /** Whether a closure can run as its component; see lib/owner-source.js. */
  function canOwn(fnPath) {
    const { node } = fnPath;
    if (node.generator || fnPath.isClassMethod()) return false;
    if (isMemoFactory(node, fnPath.parent)) return false;
    if (node.body.directives && node.body.directives.length > 0) return false;
    return node.async || !redeclaresParam(fnPath);
  }

  /** Makes a nested closure run as its component (lib/owner-source.js). */
  function injectOwner(fnPath) {
    const { node } = fnPath;
    capturedClosures.add(node);

    if (!node.async) {
      const inner = t.arrowFunctionExpression([], node.body);
      syntheticClosures.add(inner);
      const call = helper("run", markerRef(), inner);
      const keepsExpression =
        fnPath.isArrowFunctionExpression() && !t.isBlockStatement(node.body);
      fnPath
        .get("body")
        .replaceWith(
          keepsExpression ? call : t.blockStatement([t.returnStatement(call)])
        );
      // The bodies too, so a function another plugin makes out of this one
      // isn't wrapped again. (Never an expression: it may be a closure itself.)
      [node.body, inner.body].forEach((body) => {
        if (t.isBlockStatement(body)) capturedClosures.add(body);
      });
      return;
    }

    const returnsExpression = !t.isBlockStatement(node.body);
    const bodyPath = ensureBlockBody(fnPath);
    capturedClosures.add(bodyPath.node);
    const frame = "_heap_f_";
    ownNodes(bodyPath, [
      "AwaitExpression",
      "ReturnStatement",
      "TryStatement",
    ]).forEach((path) => {
      if (path.isAwaitExpression()) {
        const awaited = t.awaitExpression(
          helper("pause", frame, path.node.argument)
        );
        path.replaceWith(helper("resume", frame, awaited));
      } else if (path.isReturnStatement()) {
        const { argument } = path.node;
        path
          .get("argument")
          .replaceWith(helper("leave", frame, ...(argument ? [argument] : [])));
      } else {
        // A rejected `await` skips its `resume`.
        const { handler, finalizer } = path.node;
        [handler && handler.body, finalizer].forEach((block) => {
          if (block) block.body.unshift(t.expressionStatement(helper("resume", frame)));
        });
      }
    });
    bodyPath.unshiftContainer(
      "body",
      t.variableDeclaration("const", [
        t.variableDeclarator(t.identifier(frame), helper("enter", markerRef())),
      ])
    );
    if (!returnsExpression) {
      bodyPath.pushContainer("body", t.expressionStatement(helper("leave", frame)));
    }
  }

  /**
   * Injects `_heap_ && 0` at the top of a nested closure's body.
   * Handles both block-body and expression-body arrows.
   *
   * We use `_heap_ && 0` instead of `void _heap_` because Vite's esbuild
   * pass strips `void expr` as dead code, removing the closure capture.
   * `_heap_ && 0` is a no-op at runtime but esbuild preserves it.
   */
  function injectVoidHeap(fnPath) {
    if (attribution && canOwn(fnPath)) {
      injectOwner(fnPath);
      return;
    }
    const captureExpr = t.expressionStatement(
      t.logicalExpression("&&", t.identifier("_heap_"), t.numericLiteral(0))
    );

    capturedClosures.add(fnPath.node);

    if (fnPath.isArrowFunctionExpression()) {
      const body = fnPath.get("body");
      if (body.isBlockStatement()) {
        body.unshiftContainer("body", captureExpr);
      } else {
        // Expression body: () => expr  →  () => { _heap_ && 0; return expr; }
        body.replaceWith(
          t.blockStatement([captureExpr, t.returnStatement(body.node)])
        );
      }
    } else {
      // FunctionExpression or FunctionDeclaration — always block body
      fnPath.get("body").unshiftContainer("body", captureExpr);
    }

    // Record the (possibly freshly synthesized) block so a re-visit via a
    // different function node that still owns this block is also skipped.
    capturedClosures.add(fnPath.node.body);
  }

  /**
   * Decides whether a nested closure should capture `_heap_`: true iff it is
   * lexically inside the block that declares `_heap_` (see markerBlocks).
   */
  function shouldInjectVoidHeap(fnPath) {
    // Don't inject into instrumented functions (components/hooks) themselves
    if (instrumentedFunctions.has(fnPath.node)) return false;
    // Don't inject into closures we synthesized (the unmount effect)
    if (syntheticClosures.has(fnPath.node)) return false;
    // Don't inject twice when Babel re-visits a closure after another plugin
    // replaced an ancestor (see capturedClosures above)
    if (capturedClosures.has(fnPath.node)) return false;
    if (capturedClosures.has(fnPath.node.body)) return false;
    // Walk up to the nearest ancestor that is either a block declaring
    // `const _heap_` or an instrumented function node. Reaching the block first
    // means the closure is lexically inside that function's body, where
    // `_heap_` is in scope: capture. Reaching the function node first means
    // the closure sits in its parameter list (default values), where body
    // vars are NOT visible: never capture there (see markerBlocks above).
    // Walking the AST rather than Babel's scope keeps this independent of
    // bindings injected mid-traversal.
    const anchor = fnPath.findParent(
      (p) => markerBlocks.has(p.node) || instrumentedFunctions.has(p.node)
    );
    if (anchor === null || !markerBlocks.has(anchor.node)) return false;
    // Inside the block, only statements after `const _heap_` may capture it
    // (see markerDeclarations). If another plugin replaced the declaration
    // node, it can't be found; capture as before.
    const body = anchor.node.body;
    const declIndex = body.findIndex((n) => markerDeclarations.has(n));
    const statement = fnPath.findParent((p) => p.parentPath === anchor);
    const stmtIndex = statement ? body.indexOf(statement.node) : -1;
    return !(declIndex !== -1 && stmtIndex !== -1 && stmtIndex < declIndex);
  }

  const plugin = {
    name: "babel-plugin-heap-markers",
    visitor: {
      // ─── Phase 0: Per-file setup and (on exit) import management ───
      Program: {
        enter(programPath, state) {
          /* eslint-disable no-param-reassign */
          state.fileImportsReact = programPath.node.body.some(
            (node) =>
              t.isImportDeclaration(node) &&
              node.source.value === "react" &&
              node.importKind !== "type"
          );
          state.needsHeapUseEffectImport = false;
          state.needsHeapUseRefImport = false;
          state.namesFromReact = new Set(
            programPath.node.body
              .filter((n) => t.isImportDeclaration(n) && n.source.value === "react")
              .flatMap((n) => n.specifiers.map((s) => s.local.name))
          );

          // When skipServerComponents is on, instrument only files that have
          // a top-level "use client" directive. Server components can't call
          // useEffect; injecting it would crash at module-load time.
          if (skipServerComponents) {
            const directives = programPath.node.directives || [];
            const hasUseClient = directives.some(
              (d) => d.value && d.value.value === "use client"
            );
            state.skipFile = !hasUseClient;
          } else {
            state.skipFile = false;
          }
          /* eslint-enable no-param-reassign */
        },
        exit(programPath, state) {
          // Runtime options, in instrumented files only. Any of them may run
          // first, so each carries the block; the first to run applies it. The
          // runtime ranks it below `window.__heapTrackerOptions` and
          // `configure()` (src/config.ts).
          const runtimeOptions = runtimeOptionsOf(options);
          if (
            injectRuntimeOptions &&
            runtimeOptions &&
            !state.skipFile &&
            state.needsHeapUseRefImport
          ) {
            programPath.unshiftContainer(
              "body",
              template.statement.ast(
                `if (typeof window !== "undefined" && !window.__heapTrackerPluginOptions) {` +
                  `window.__heapTrackerPluginOptions = ${JSON.stringify(runtimeOptions)};` +
                  `window.__heapTracker && window.__heapTracker.setPluginOptions && ` +
                  `window.__heapTracker.setPluginOptions(window.__heapTrackerPluginOptions);` +
                  `}`
              )
            );
          }

          if (attribution && state.needsHeapUseRefImport) {
            programPath.pushContainer("body", template.statements.ast(HELPERS));
          }

          const specifiers = [];
          if (state.needsHeapUseRefImport) {
            specifiers.push(
              t.importSpecifier(
                t.identifier(USE_REF_ALIAS),
                t.identifier("useRef")
              )
            );
          }
          if (state.needsHeapUseEffectImport) {
            specifiers.push(
              t.importSpecifier(
                t.identifier(USE_EFFECT_ALIAS),
                t.identifier("useEffect")
              )
            );
          }
          if (specifiers.length === 0) return;

          // Try to attach to an existing react import. Skip ones that use a
          // namespace specifier (`import * as React from "react"`) — you can't
          // mix `* as X` with named specifiers in the same declaration.
          // Also skip type-only imports (`import type {...} from "react"`),
          // which Babel's TS transform strips wholesale, taking our added
          // value specifiers with them.
          const reuseTarget = programPath.node.body.find(
            (node) =>
              t.isImportDeclaration(node) &&
              node.source.value === "react" &&
              node.importKind !== "type" &&
              !node.specifiers.some((s) => t.isImportNamespaceSpecifier(s))
          );

          if (reuseTarget) {
            reuseTarget.specifiers.push(...specifiers);
          } else {
            programPath.unshiftContainer(
              "body",
              t.importDeclaration(specifiers, t.stringLiteral("react"))
            );
          }
        },
      },

      // ─── Phase 1: Detect components and inject marker declarations ───

      // Handle: function MyComponent() { ... }
      // Handle: export default function MyComponent() { ... }
      // Handle: function useMyHook() { ... }
      FunctionDeclaration(fnPath, state) {
        if (state.skipFile) return;
        // Already instrumented on an earlier visit (Babel re-queues subtrees
        // another plugin replaced in the same pass) — never inject twice.
        if (instrumentedFunctions.has(fnPath.node)) return;

        // ─── Phase 1: is this declaration itself a component or hook? ───
        const name = fnPath.node.id?.name;
        if (name && !isExcludedName(name)) {
          // Custom hooks: any .ts/.tsx/.js/.jsx file, use* prefix. Files that
          // don't import React may have `use*` utilities that aren't hooks.
          const isHook =
            trackHooks &&
            state.fileImportsReact &&
            isCustomHook(name) &&
            isJSOrTSFile(state.filename);
          if (isHook || (isPascalCase(name) && isComponent(fnPath, state))) {
            instrumentedFunctions.add(fnPath.node);
            injectMarkerVariable(fnPath.get("body"), name, state);
            return;
          }
        }

        // ─── Phase 2: a nested function declaration inside an instrumented
        // component/hook. Mirrors the ArrowFunctionExpression /
        // FunctionExpression visitors so `function helper() {}` captures
        // _heap_ too — otherwise a leak whose sole retainer is a nested
        // function declaration would go undetected (and diverge from the Oxc
        // engine, which already instruments these).
        if (!isJSOrTSFile(state.filename)) return;
        if (shouldInjectVoidHeap(fnPath)) {
          injectVoidHeap(fnPath);
        }
      },

      // Handle: const MyComponent = () => { ... }
      // Handle: const MyComponent = memo(() => { ... })
      // Handle: const MyComponent = forwardRef((props, ref) => { ... })
      // Handle: const useMyHook = () => { ... }
      VariableDeclarator(varPath, state) {
        if (state.skipFile) return;
        const name = varPath.node.id?.name;
        if (!name) return;
        if (isExcludedName(name)) return;

        const isHook = isCustomHook(name) && trackHooks;
        if (!isHook && !isPascalCase(name)) return;
        if (isHook && !state.fileImportsReact) return;
        if (isHook && !isJSOrTSFile(state.filename)) return;

        const init = varPath.get("init");
        // For hooks, the init can be a direct arrow/function (no memo/forwardRef wrapper)
        let fnPath;
        if (isHook) {
          fnPath =
            init.isArrowFunctionExpression() || init.isFunctionExpression()
              ? init
              : null;
        } else {
          fnPath = resolveComponentFunction(init);
        }
        if (!fnPath) return;

        // A hook is one by its name; a component needs more than that.
        if (!isHook && !isComponent(fnPath, state)) return;

        // Phase 1 can be re-run on the same node when another plugin replaces
        // an ancestor in the same pass; never inject the marker twice.
        if (instrumentedFunctions.has(fnPath.node)) return;
        instrumentedFunctions.add(fnPath.node);
        const bodyPath = ensureBlockBody(fnPath);
        injectMarkerVariable(bodyPath, name, state);
      },

      // ─── Phase 2: Inject void _heap_ into nested closures ───
      //
      // These visitors run on EVERY arrow/function expression in the file.
      // Babel's depth-first traversal ensures that by the time we visit
      // a nested closure, the parent component's marker has already been
      // injected (because VariableDeclarator/FunctionDeclaration visitors
      // run on the parent node first in the enter phase).

      ArrowFunctionExpression(fnPath, state) {
        if (state.skipFile) return;
        if (!isJSOrTSFile(state.filename)) return;
        if (shouldInjectVoidHeap(fnPath)) {
          injectVoidHeap(fnPath);
        }
      },

      FunctionExpression(fnPath, state) {
        if (state.skipFile) return;
        if (!isJSOrTSFile(state.filename)) return;
        if (shouldInjectVoidHeap(fnPath)) {
          injectVoidHeap(fnPath);
        }
      },

      ObjectMethod(fnPath, state) {
        if (state.skipFile) return;
        if (!isJSOrTSFile(state.filename)) return;
        if (shouldInjectVoidHeap(fnPath)) {
          injectVoidHeap(fnPath);
        }
      },

      ClassMethod(fnPath, state) {
        if (state.skipFile) return;
        if (!isJSOrTSFile(state.filename)) return;
        if (shouldInjectVoidHeap(fnPath)) {
          injectVoidHeap(fnPath);
        }
      },
    },
  };
  if (!attribution) return plugin;

  // With attribution, instrument the whole file in a pass of its own, before
  // other plugins get to the closures. They replace functions with new ones
  // (an async function with a state machine, for old targets), which would be
  // wrapped again. Capturing the marker twice is harmless; that isn't.
  // The React Compiler, if listed after this plugin, also needs to see where
  // `__heap_useRef` comes from: imports and scopes have to be complete.
  const { Program, ...instrument } = plugin.visitor;
  const enter = (programPath, state) => {
    Program.enter(programPath, state);
    programPath.traverse(instrument, state);
    Program.exit(programPath, state);
    programPath.scope.crawl();
  };
  return { ...plugin, visitor: { Program: { enter } } };
};
