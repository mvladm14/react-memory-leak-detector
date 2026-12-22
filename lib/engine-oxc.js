/**
 * Oxc engine for react-memory-leak-detector's bundler integrations: the Vite
 * plugin (`../vite.js`) and the Next.js loader (`./next-loader.js`). The
 * dispatcher in `./engine.js` selects it by default.
 *
 * Same job as the Babel engine (`engine-babel.js`) — inject heap markers into
 * React components/hooks as a pre-transform step — but built natively for Oxc
 * instead of shelling out to a second full compiler:
 *
 *   1. Parse with `oxc-parser` → an ESTree AST with byte-accurate `start`/`end`
 *      offsets. Oxc parses TS/JSX/decorators natively, so there is no
 *      `parserPlugins` foot-gun.
 *   2. Walk the AST in JS to find components/hooks and their nested closures.
 *   3. Splice the marker code in with `magic-string` at the relevant offsets.
 *      The original bytes are preserved untouched (JSX/TS included) and the
 *      sourcemap falls out for free — no reprint, unlike the Babel engine.
 *
 * The *injected code shapes* are identical to the Babel plugin, so the runtime
 * tracker and heap-snapshot workflow are unchanged. See `../babel-plugin.js`
 * for the rationale behind each injected construct (useRef-held marker,
 * `_heap_ && 0` closure capture, unmount effect).
 *
 * Requires `oxc-parser` and `magic-string`.
 */
const {
  isPascalCase,
  isCustomHook,
  isHookCallee,
  isComponentFunction,
  mayUseReact,
  isExcludedName,
  isReactFile,
  isJSOrTSFile,
} = require("./predicates");
const { HELPERS, isMemoFactory } = require("./owner-source");

// `oxc-parser` and `magic-string` are ESM-only packages. Loading them from this
// CommonJS module with `require()` only works on Node ≥20.19 / ≥22.12 (which
// support `require(esm)`); on older Node — still within this package's supported
// range — it throws ERR_REQUIRE_ESM. Dynamic `import()` works everywhere, so we
// lazy-load both once and cache the result. This is why `transform` is async.
// `error.code` set on the failure thrown when oxc-parser/magic-string can't be
// loaded, so the auto-detect dispatcher can fall back to the Babel engine.
const OXC_UNAVAILABLE = "ERR_HEAP_OXC_UNAVAILABLE";

let depsPromise;
function loadDeps() {
  if (!depsPromise) {
    depsPromise = Promise.all([
      import("oxc-parser"),
      import("magic-string"),
    ])
      .then(([oxc, ms]) => ({
        parseSync: oxc.parseSync,
        // magic-string exposes the constructor as both `.default` and `.MagicString`.
        MagicString: ms.default || ms.MagicString,
      }))
      .catch((err) => {
        // `oxc-parser` can resolve on disk yet still fail to load (e.g. no
        // prebuilt native binding for this platform, or an unsupported Node).
        // Don't cache the rejected promise, and surface an actionable message
        // instead of a cryptic module-load error repeated per file.
        depsPromise = undefined;
        // Trailing periods stripped: the reason is embedded mid-sentence.
        const original = String((err && err.message) || err).replace(/[.\s]+$/, "");
        const reason =
          `oxc-parser/magic-string failed to load on Node ${process.version} ` +
          `(${process.platform}-${process.arch}): ${original}`;
        // This full message is what users see when they forced
        // `engine: "oxc"`. The Babel alternative is not a given: @babel/core
        // is an optional peer dependency (Next.js apps usually lack it).
        const wrapped = new Error(
          `[react-memory-leak-detector] the "oxc" engine is unavailable: ${reason}. ` +
            `oxc-parser needs Node ^20.19 or >=22.12 and a prebuilt native binding ` +
            `for your platform; reinstalling dependencies on a supported Node ` +
            `usually fixes it. Alternatively, pass engine: "babel" (requires ` +
            `"@babel/core" to be installed).`,
        );
        // Tagged so the auto-detect dispatcher in ./engine.js can tell a
        // dependency-load failure (→ fall back to Babel) apart from a real
        // transform error (→ propagate); `reason` lets it word its own message.
        wrapped.code = OXC_UNAVAILABLE;
        wrapped.reason = reason;
        throw wrapped;
      });
  }
  return depsPromise;
}

const USE_EFFECT_ALIAS = "__heap_useEffect";
const USE_REF_ALIAS = "__heap_useRef";

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

// ─── AST helpers ────────────────────────────────────────────────────────────

/** Generic ESTree walk. `visit(node, parent)` runs in pre-order. */
function walk(node, parent, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c && typeof c.type === "string") walk(c, node, visit);
      }
    } else if (child && typeof child.type === "string") {
      walk(child, node, visit);
    }
  }
}

/** Calls `visit(child, key)` for every direct child node. */
function forEachChild(node, visit) {
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c && typeof c.type === "string") visit(c, key);
      }
    } else if (child && typeof child.type === "string") {
      visit(child, key);
    }
  }
}

/** True if a JSX element/fragment appears anywhere inside `fnNode`. */
function containsJSX(fnNode) {
  let found = false;
  walk(fnNode, null, (n) => {
    if (n.type === "JSXElement" || n.type === "JSXFragment") found = true;
  });
  return found;
}

/** True if `fnNode` calls a hook itself, rather than in a function inside it. */
function callsHook(fnNode, namesFromReact) {
  let found = false;
  const visit = (node) => {
    if (found || FUNCTION_TYPES.has(node.type)) return;
    if (
      node.type === "CallExpression" &&
      !node.optional &&
      isHookCallee(node.callee, namesFromReact)
    ) {
      found = true;
      return;
    }
    forEachChild(node, visit);
  };
  visit(fnNode.body);
  return found;
}

/**
 * Resolves the inner function node from a variable initializer, unwrapping the
 * common component wrappers `memo()` / `forwardRef()` (and their `React.`
 * member forms). Mirrors `resolveComponentFunction` in the Babel plugin.
 */
function resolveComponentFunction(init) {
  if (!init) return null;
  if (
    init.type === "ArrowFunctionExpression" ||
    init.type === "FunctionExpression"
  ) {
    return init;
  }
  if (init.type === "CallExpression") {
    const callee = init.callee;
    let calleeName = null;
    if (callee.type === "Identifier") calleeName = callee.name;
    else if (
      callee.type === "MemberExpression" &&
      callee.property.type === "Identifier"
    ) {
      calleeName = callee.property.name;
    }
    if (calleeName === "memo" || calleeName === "forwardRef") {
      const first = init.arguments && init.arguments[0];
      if (!first) return null;
      if (
        first.type === "ArrowFunctionExpression" ||
        first.type === "FunctionExpression"
      ) {
        return first;
      }
      if (first.type === "CallExpression") return resolveComponentFunction(first);
    }
  }
  return null;
}

/**
 * Where to splice code at the top of a statement list without breaking its
 * directive prologue (`"use client"`, `"use strict"`, `"use no memo"`, …).
 * A directive only counts while it precedes every other statement, so anything
 * injected in front of it silently demotes it to a plain string expression —
 * e.g. a Next.js Client Component would be treated as a Server Component.
 * Returns the offset just past the last leading directive (or `fallback` when
 * there is none) and the separator to emit first: `;` if that directive has no
 * semicolon of its own, so the injected code can't fuse with it.
 */
function afterDirectives(code, statements, fallback) {
  let last = null;
  for (const st of statements) {
    if (st.type !== "ExpressionStatement" || typeof st.directive !== "string") {
      break;
    }
    last = st;
  }
  if (!last) return { at: fallback, sep: "" };
  return { at: last.end, sep: code[last.end - 1] === ";" ? "" : ";" };
}

/** Splices `text` at the top of the module, after its directive prologue. */
function prependToProgram(s, program, text) {
  const { at, sep } = afterDirectives(s.original, program.body, null);
  if (at === null) s.prepend(text + "\n");
  else s.appendLeft(at, sep + "\n" + text);
}

// ─── Injected source builders ───────────────────────────────────────────────

/**
 * The `typeof window !== "undefined" && window.__heapTracker && window.__heapTracker.<m>(...)`
 * guard, matching the Babel plugin's `buildTrackerMemberCall`.
 */
function trackerCall(method, args) {
  return `typeof window !== "undefined" && window.__heapTracker && window.__heapTracker.${method}(${args})`;
}

/**
 * The marker block injected at the top of a component/hook body. `_heap_` is
 * the ref (closures capture it); the render body reads `.current` only in the
 * lazy-initialization check, and everything is `const`, so the React Compiler
 * can still compile the function. See `injectMarkerVariable` in
 * ../babel-plugin.js.
 */
function markerSource(name, withUnmountEffect) {
  const marker = `${name}$Heap`;
  let src =
    `const _heap_ = ${USE_REF_ALIAS}(null);` +
    `if (_heap_.current === null) {` +
    // Named by a string literal, which survives minification.
    `const _heap_m_ = { [Symbol.toStringTag]: ${JSON.stringify(marker)} };` +
    `_heap_.current = _heap_m_;` +
    trackerCall("track", `_heap_m_, ${JSON.stringify(name)}`) +
    `;}`;
  if (withUnmountEffect) {
    src +=
      `${USE_EFFECT_ALIAS}(() => {` +
      trackerCall("markMounted", "_heap_.current") +
      `;return () => ${trackerCall("markUnmounted", "_heap_.current")};` +
      `}, []);`;
  }
  return src;
}

/** Names bound by a pattern or parameter. */
function boundNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern.name);
      break;
    case "ObjectPattern":
      pattern.properties.forEach((p) =>
        boundNames(p.type === "RestElement" ? p : p.value, out),
      );
      break;
    case "ArrayPattern":
      pattern.elements.forEach((e) => boundNames(e, out));
      break;
    case "AssignmentPattern":
      boundNames(pattern.left, out);
      break;
    case "RestElement":
      boundNames(pattern.argument, out);
      break;
    case "TSParameterProperty":
      boundNames(pattern.parameter, out);
      break;
    default:
  }
  return out;
}

/** Whether a `var` in the function's own scope is named like a parameter. */
function redeclaresParam(fnNode) {
  const params = new Set();
  fnNode.params.forEach((p) => boundNames(p).forEach((n) => params.add(n)));
  if (params.size === 0) return false;
  let found = false;
  const visit = (node) => {
    if (found || FUNCTION_TYPES.has(node.type)) return;
    if (node.type === "VariableDeclaration" && node.kind === "var") {
      found = node.declarations.some((d) =>
        boundNames(d.id).some((n) => params.has(n)),
      );
    }
    forEachChild(node, visit);
  };
  visit(fnNode.body);
  return found;
}

/** Whether a closure can run as its component; see ./owner-source.js. */
function canOwn(fnNode, parent) {
  if (fnNode.generator) return false;
  if (parent && parent.type === "MethodDefinition") return false;
  if (isMemoFactory(fnNode, parent)) return false;
  const { body } = fnNode;
  if (
    body.type === "BlockStatement" &&
    body.body.length > 0 &&
    typeof body.body[0].directive === "string"
  ) {
    return false;
  }
  return fnNode.async || !redeclaresParam(fnNode);
}

module.exports = function heapMarkersOxcEngine(options = {}) {
  const {
    include = /\.[cm]?[jt]sx?$/,
    exclude,
    apply = "serve",
    // parserPlugins is accepted for API symmetry with the Babel engine but
    // unused: Oxc parses TS/JSX/decorators natively.
    parserPlugins: _parserPlugins,
    excludeNames = [],
    excludeUnmountTracking = [],
    trackHooks = true,
    skipServerComponents = false,
    // Whether to inject attribution (./owner-source.js). The integrations
    // decide: development only. A function when that is known only later.
    attribution = false,
    // Runtime options (logging, leakAgeMs, …) are not injected here: they are
    // delivered once, through the runtime (./runtime-options.js).
  } = options;

  const isExcludedFromUnmountTracking = (name) =>
    excludeUnmountTracking.some((re) => re.test(name));

  /** Pass 2 with attribution. */
  function injectOwned(code, file, program, instrumented, namesFromReact, MagicString) {
    const s = new MagicString(code);
    let needsUseEffect = false;

    // Everything is inserted in source order: openers before visiting a node's
    // children, closers after. Insertions at one offset then nest correctly.
    const insert = (at, text) => s.appendLeft(at, text);
    const around = (node, before, after, visitChildren) => {
      insert(node.start, before);
      visitChildren();
      insert(node.end, after);
    };

    /**
     * `scope` says what the nearest enclosing function is:
     *   null     outside every component and hook
     *   "body"   a component or hook itself
     *   "sync"   a closure, or anything else that needs no bracketing
     *   "async"  an async closure with a frame
     */
    const visit = (node, parent, scope) => {
      const children = (next = scope) =>
        forEachChild(node, (child) => visit(child, node, next));

      if (FUNCTION_TYPES.has(node.type)) {
        visitFunction(node, parent, scope);
      } else if (
        scope === "body" &&
        node.type === "CallExpression" &&
        !node.optional &&
        node.callee.type === "Identifier" &&
        isCustomHook(node.callee.name) &&
        // Hooks React ships aren't instrumented: nothing needs their caller.
        !namesFromReact.has(node.callee.name)
      ) {
        around(node, "__heap_hooked(__heap_hook(() => _heap_), ", ")", children);
      } else if (scope === "async" && node.type === "AwaitExpression") {
        insert(node.start, "__heap_resume(_heap_f_, ");
        around(node.argument, "__heap_pause(_heap_f_, ", ")", children);
        insert(node.end, ")");
      } else if (scope === "async" && node.type === "ReturnStatement") {
        if (node.argument) {
          // Parenthesized: `return a, b` is one value.
          around(node.argument, "__heap_leave(_heap_f_, (", "))", children);
        } else {
          insert(node.start + "return".length, " __heap_leave(_heap_f_)");
        }
      } else if (scope === "async" && node.type === "TryStatement") {
        // A rejected `await` skips its `resume`.
        visit(node.block, node, scope);
        if (node.handler) {
          if (node.handler.param) visit(node.handler.param, node.handler, scope);
          insert(node.handler.body.start + 1, "__heap_resume(_heap_f_);");
          visit(node.handler.body, node.handler, scope);
        }
        if (node.finalizer) {
          insert(node.finalizer.start + 1, "__heap_resume(_heap_f_);");
          visit(node.finalizer, node, scope);
        }
      } else {
        children();
      }
    };

    const visitFunction = (node, parent, scope) => {
      const { body } = node;
      const isBlock = body.type === "BlockStatement";
      const hit = instrumented.get(node);
      // What the body becomes: text around its statements, or around its
      // expression.
      let inner = scope;
      let block = ["", ""];
      let expression = ["", ""];
      if (hit) {
        const withEffect = !isExcludedFromUnmountTracking(hit.name);
        if (withEffect) needsUseEffect = true;
        const marker = markerSource(hit.name, withEffect);
        inner = "body";
        block = [marker, ""];
        expression = [`{ ${marker} return `, "; }"];
      } else if (scope !== null) {
        if (!canOwn(node, parent)) {
          inner = "sync";
          block = ["_heap_ && 0;", ""];
          expression = ["{ _heap_ && 0; return ", "; }"];
        } else if (node.async) {
          const enter = "const _heap_f_ = __heap_enter(() => _heap_);";
          inner = "async";
          block = [enter, ";__heap_leave(_heap_f_);"];
          expression = [`{ ${enter} return __heap_leave(_heap_f_, `, "); }"];
        } else {
          inner = "sync";
          block = ["return __heap_run(() => _heap_, () => {", "});"];
          expression = ["__heap_run(() => _heap_, () => ", ")"];
        }
      }

      forEachChild(node, (child, key) => {
        if (key === "body") return;
        // Parameters (default values) belong to the enclosing scope, but a
        // component's own can't see its `_heap_`; see `inject` below.
        const paramScope = hit ? null : scope === null ? null : "sync";
        visit(child, node, paramScope);
      });
      if (isBlock) {
        const { at, sep } = afterDirectives(code, body.body, body.start + 1);
        insert(at, sep + block[0]);
        forEachChild(body, (child) => visit(child, body, inner));
        insert(body.end - 1, block[1]);
      } else {
        around(body, expression[0], expression[1], () => visit(body, node, inner));
      }
    };

    visit(program, null, null);

    const specifiers = [`useRef as ${USE_REF_ALIAS}`];
    if (needsUseEffect) specifiers.push(`useEffect as ${USE_EFFECT_ALIAS}`);
    prependToProgram(
      s,
      program,
      `import { ${specifiers.join(", ")} } from "react"; ${HELPERS}`,
    );
    return {
      code: s.toString(),
      map: s.generateMap({ hires: true, source: file }),
    };
  }

  return {
    name: "react-memory-leak-detector",
    enforce: "pre",
    apply,
    async transform(code, id) {
      const file = id.split("?", 1)[0];
      if (id.includes("\0") || file.includes("/node_modules/")) return null;
      if (!include.test(file)) return null;
      if (exclude && exclude.test(file)) return null;
      if (!mayUseReact(code)) return null;

      const { parseSync, MagicString } = await loadDeps();
      const parsed = parseSync(file, code);
      // Bail quietly on parse errors rather than crashing the dev server; the
      // downstream React transformer will surface a proper diagnostic.
      if (parsed.errors && parsed.errors.length) return null;
      const program = parsed.program;

      const reactImports = program.body.filter(
        (n) =>
          n.type === "ImportDeclaration" &&
          n.source.value === "react" &&
          n.importKind !== "type",
      );
      const fileImportsReact = reactImports.length > 0;
      const namesFromReact = new Set(
        reactImports.flatMap((n) => n.specifiers.map((sp) => sp.local.name)),
      );

      if (skipServerComponents) {
        const hasUseClient = program.body.some(
          (n) => n.type === "ExpressionStatement" && n.directive === "use client",
        );
        if (!hasUseClient) return null;
      }

      // ── Pass 1: detect the component/hook functions to instrument ──
      // Map<functionNode, { name }>
      const instrumented = new Map();

      const isComponent = (fnNode) =>
        isComponentFunction({
          reactFile: isReactFile(file, include),
          importsReact: fileImportsReact,
          containsJSX: () => containsJSX(fnNode),
          callsHook: () => callsHook(fnNode, namesFromReact),
        });
      // A file that doesn't import react may have a `use*` utility that isn't
      // a hook.
      const mayDeclareHook =
        trackHooks && fileImportsReact && isJSOrTSFile(file, include);

      walk(program, null, (node) => {
        if (node.type === "FunctionDeclaration") {
          const name = node.id && node.id.name;
          if (!name || isExcludedName(name, excludeNames)) return;
          if (
            isCustomHook(name)
              ? mayDeclareHook
              : isPascalCase(name) && node.body && isComponent(node)
          ) {
            instrumented.set(node, { name });
          }
        } else if (node.type === "VariableDeclarator") {
          const name = node.id && node.id.type === "Identifier" && node.id.name;
          if (!name || isExcludedName(name, excludeNames)) return;
          if (isCustomHook(name)) {
            const { init } = node;
            if (
              mayDeclareHook &&
              init &&
              (init.type === "ArrowFunctionExpression" ||
                init.type === "FunctionExpression")
            ) {
              instrumented.set(init, { name });
            }
          } else if (isPascalCase(name)) {
            const fnNode = resolveComponentFunction(node.init);
            if (fnNode && isComponent(fnNode)) instrumented.set(fnNode, { name });
          }
        }
      });

      if (instrumented.size === 0) return null;

      if (typeof attribution === "function" ? attribution() : attribution) {
        return injectOwned(
          code, file, program, instrumented, namesFromReact, MagicString,
        );
      }

      // ── Pass 2: splice markers + closure captures ──
      const s = new MagicString(code);
      let needsUseRef = false;
      let needsUseEffect = false;

      /** Prepend `text` inside a function body (handles expression bodies). */
      const prependInBody = (fnNode, text) => {
        const body = fnNode.body;
        if (body.type === "BlockStatement") {
          // After any function-level directives ("use no memo", "use server").
          const { at, sep } = afterDirectives(code, body.body, body.start + 1);
          s.appendLeft(at, sep + text);
        } else {
          // Expression body: `=> expr` → `=> { <text> return expr; }`
          s.appendLeft(body.start, `{ ${text} return `);
          s.appendLeft(body.end, "; }");
        }
      };

      // depth = number of instrumented ancestor functions we're nested inside.
      const inject = (node, depth) => {
        let childDepth = depth;
        let hit = null;
        if (FUNCTION_TYPES.has(node.type)) {
          hit = instrumented.get(node);
          if (hit) {
            const withEffect = !isExcludedFromUnmountTracking(hit.name);
            prependInBody(node, markerSource(hit.name, withEffect));
            needsUseRef = true;
            if (withEffect) needsUseEffect = true;
            childDepth = depth + 1;
          } else if (depth > 0) {
            // Nested closure inside an instrumented function — capture _heap_.
            prependInBody(node, "_heap_ && 0;");
          }
        }
        for (const key of Object.keys(node)) {
          if (key === "type" || key === "start" || key === "end") continue;
          // An instrumented function's OWN params (default-value closures)
          // can't see its body `const _heap_` — parameter expressions get a
          // separate environment — so capturing there would throw
          // ReferenceError when the default runs. Never capture there, even
          // when nested inside another instrumented function (depth 0 rather
          // than the outer depth), to match the Babel plugin exactly.
          const d = hit && key === "params" ? 0 : childDepth;
          const child = node[key];
          if (Array.isArray(child)) {
            for (const c of child) {
              if (c && typeof c.type === "string") inject(c, d);
            }
          } else if (child && typeof child.type === "string") {
            inject(child, d);
          }
        }
      };
      inject(program, 0);

      // ── Prelude: aliased react import ──
      const prelude = [];
      const specifiers = [];
      if (needsUseRef) specifiers.push(`useRef as ${USE_REF_ALIAS}`);
      if (needsUseEffect) specifiers.push(`useEffect as ${USE_EFFECT_ALIAS}`);
      if (specifiers.length) {
        // A second `import ... from "react"` is valid ESM and avoids the
        // fragile surgery of editing an existing import's specifier list.
        prelude.push(`import { ${specifiers.join(", ")} } from "react";`);
      }
      if (prelude.length) prependToProgram(s, program, prelude.join("\n"));

      return {
        code: s.toString(),
        map: s.generateMap({ hires: true, source: file }),
      };
    },
  };
};

// Exposed so ./engine.js can identify a dependency-load failure and fall back.
module.exports.OXC_UNAVAILABLE = OXC_UNAVAILABLE;
