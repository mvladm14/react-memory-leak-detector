// The code injected for attribution (lib/owner-source.js).
//
//   1. Both engines emit the same program.
//   2. It does what the original did: results, `this`, `arguments`, errors and
//      the order of microtasks, with the runtime and without it.
//   3. It says who is running, across `await`, errors and nested hooks.
//   4. It is injected in development only.

const babel = require("@babel/core");
const generate = require("@babel/generator").default;
const { createEngine } = require("../lib/engine");
const plugin = require("../babel-plugin");
const { oxcAvailable } = require("./oxc-available");

const ENGINES = oxcAvailable ? ["oxc", "babel"] : ["babel"];

async function instrument(engine, code, options = {}) {
  const result = await createEngine({
    engine,
    silent: true,
    attribution: true,
    ...options,
  }).transform(code, "/app/src/Card.tsx");
  return result.code;
}

const CORPUS = {
  shapes: `
    import React, { useCallback as useCb, useEffect, useMemo, useState } from "react";
    import type { X } from "react";
    import { useTick } from "./tick";
    export function Card({ id, f = () => 1 }: any) {
      "use no memo"
      const [n] = useState(() => 0);
      const t = useTick(id, () => n).value
      useTick(useTick<number>(1))
      const optional = useTick?.()
      useEffect(() => {
        let on = true;
        (async () => {
          try {
            const r = await fetch(await url());
            if (!r) return;
            setInterval(() => r, 1)
          } catch { log() } finally { done() }
          return a, b
        })();
        return () => { on = false }
      }, [id]);
      const o = { *gen() { yield 1 }, m() { return this.x }, async a() { await 1 }, get g() { return 1 }, async *ag() { await 2 } };
      function redeclared(a: any) { var a = a || 1; return a }
      function redeclaredDeep({ b: [c], ...r }: any) { for (var r of []) {} return c }
      function worklet() { "worklet"; return 1 }
      async function action() { "use server"; await 1 }
      class K { m() { return 1 } async am() { await 1 } p = () => this; static q = async () => { await 1 } }
      const deep = () => () => async () => { for await (const z of y()) { await z } return await (async () => 1)() }
      const memo = useMemo(() => () => 1, []); const memo2 = React.useMemo(() => { return { a: () => 1 } }, []);
      const empty = () => {}; const emptyAsync = async () => {}
      return <b onClick={async () => await save()} onX={() => ({ a: 1 })}>{[1].map(x => <i key={x}/>)}</b>
    }
    export const useThing = (cb = () => 2) => { const v = useTick(); return useCb(async (q = () => 1) => { return }, [v]) }
    export const Expr = React.memo(() => <p>{useTick()}</p>)
    function Outer() { function Inner({ z = () => 1 }) { return <i onClick={() => z()}/> } return <Inner/> }
  `,
  "no semicolons": `
import { useState } from "react"
export function Card() {
  const x = 1
  useFoo()
  const go = async () => {
    let a = 1
    await a
    await a // comment
    return await a // another
  }
  const one = async x => { await x }
  return <b onClick={go}>{x}</b>
}`,
};

/** The program, whatever its formatting. */
function normalize(code) {
  const ast = babel.parseSync(code, {
    filename: "/app/src/Card.tsx",
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ["typescript", "jsx"] },
  });
  const t = babel.types;
  const isHelper = (n) => t.isFunctionDeclaration(n) && n.id.name.startsWith("__heap_");
  const helpers = ast.program.body.filter(isHelper).map((n) => generate(n).code);
  babel.traverse(ast, {
    EmptyStatement(path) {
      path.remove();
    },
    // \`=> { return x; }\` and \`=> x\`; the engines differ where Babel must reprint.
    ArrowFunctionExpression({ node }) {
      const [only, more] = t.isBlockStatement(node.body) ? node.body.body : [];
      if (!only || more || node.body.directives.length) return;
      if (t.isReturnStatement(only) && only.argument) node.body = only.argument;
      else if (t.isExpressionStatement(only) && /markUnmounted/.test(generate(only).code)) {
        node.body = only.expression;
      }
    },
  });
  const rest = ast.program.body.filter((n) => !isHelper(n) && !t.isImportDeclaration(n));
  return [...helpers.sort(), generate(t.program(rest), { comments: false }).code].join("\n");
}

(oxcAvailable ? describe : describe.skip)("both engines emit the same program", () => {
  test.each(Object.keys(CORPUS))("%s", async (name) => {
    const [oxc, fromBabel] = await Promise.all(
      ["oxc", "babel"].map((engine) => instrument(engine, CORPUS[name])),
    );
    expect(normalize(oxc)).toBe(normalize(fromBabel));
    expect(normalize(oxc)).toMatch(/__heap_(run|enter)\(\(\) => _heap_/);
  });
});

/** Evaluates a module that exports `Card`, and calls it with fake hooks. */
function evaluate(code, { targets = { node: "current" }, plugins = [], app } = {}) {
  const out = babel.transformSync(code, {
    filename: "/app/src/Card.tsx",
    babelrc: false,
    configFile: false,
    presets: [
      ["@babel/preset-env", { targets, modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "classic" }],
      "@babel/preset-typescript",
    ],
    plugins,
  }).code;
  const mod = { exports: {} };
  const react = {
    createElement: (type, props) => props,
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: (current) => ({ current }),
    useEffect: (fn) => void fn(),
  };
  react.default = react;
  react.__esModule = true;
  // eslint-disable-next-line no-new-func
  new Function("require", "module", "exports", out)(
    (id) => ({ react, app })[id] ?? require(id),
    mod,
    mod.exports,
  );
  return mod.exports;
}

const PROGRAM = `
  import React, { useState } from "react";
  export function Card({ note, tick }) {
    const self = { name: "self" };
    function sum() { return [...arguments].reduce((a, b) => a + b, 0) + (this === self ? 100 : 0); }
    note("this and arguments", sum.call(self, 1, 2, 3), sum.length, sum.name);
    const named = (a, b = a * 2, ...rest) => [a, b, rest.length];
    note("params", named(1), named(1, 2, 3, 4), named.length, named.name);
    function redeclared(a) { var a = a || "default"; return a; }
    note("var like a param", redeclared("given"), redeclared());
    function hoisted() { return inner(); function inner() { return "hoisted"; } }
    note(hoisted());
    function Legacy(x) { this.x = x; this.target = new.target === Legacy; }
    note("new", new Legacy(1).x, new Legacy(1).target, new Legacy(1) instanceof Legacy);
    class Base { who() { return "base"; } }
    const object = { __proto__: new Base(), who() { return "own " + super.who(); }, get twice() { return this.n * 2; }, n: 4 };
    note("super and getters", object.who(), object.twice);
    class Derived extends Base { constructor() { super(); this.made = true; } arrow = () => this.made; }
    note("class", new Derived().arrow(), new Derived().who());
    function* gen() { const got = yield 1; yield got + 1; }
    const it = gen(); note("generator", it.next().value, it.next(5).value);
    try { (() => { throw new Error("sync"); })(); } catch (e) { note("throws", e.message); }
    note("early return", [1, 2, 3].map((x) => { if (x === 2) return "two"; return x; }));
    note("falls off the end", (() => {})(), typeof (async () => {})().then);

    const run = async () => {
      const step = async (label, fn) => {
        try { note(label, "resolved", await fn()); } catch (e) { note(label, "rejected", e.message); }
      };
      await step("sequence", async () => { return 1, 2; });
      await step("nested await", async () => (await (async () => [await 1, await 2])()).join());
      await step("sync throw", async () => { throw new Error("first"); });
      await step("late throw", async () => { await 0; throw new Error("later"); });
      await step("catch", async () => { try { await Promise.reject(new Error("x")); } catch (e) { return "caught " + e.message; } });
      await step("finally wins", async () => { try { return "try"; } finally { await 0; return "finally"; } });
      await step("finally passes", async () => { try { return "try"; } finally { note("cleanup"); } });
      await step("thenable", async () => await { then(ok) { ok("thenable"); } });
      await step("loop", async () => { let s = 0; for (const x of [1, 2, 3]) { if (x === 2) continue; s += await x; } return s; });
      await step("for await", async () => { let s = ""; for await (const x of (async function* () { yield "a"; yield "b"; })()) s += x; return s; });
      await step("async this", async function () { await 0; return this === undefined; });
      await step("default param throws", async (x = (() => { throw new Error("param"); })()) => x);
      await step("label", async () => { out: for (;;) { for (;;) { await 0; break out; } } return "out"; });
    };
    const order = async () => {
      const track = (name) => async () => { for (let i = 0; i < 4; i++) { tick(name + i); await null; } return name; };
      const a = track("a")(), b = track("b")();
      tick("sync");
      (async () => tick("arrow " + await a))();
      Promise.resolve().then(() => tick("p1")).then(() => tick("p2")).then(() => tick("p3"));
      await b; tick("after b");
    };
    return { run, order, element: <i /> }; // JSX: what makes it a component
  }
`;

async function play(exports) {
  const log = [];
  const note = (...args) => log.push(JSON.stringify(args));
  const { run, order } = exports.Card({ note, tick: (x) => log.push(x) });
  await run();
  await order();
  await new Promise((resolve) => setTimeout(resolve, 5));
  return log;
}

function withRuntime() {
  if (!window.__heapTracker) {
    window.__heapTrackerOptions = { logging: false };
    require("../src/heap-markers-runtime-with-attribution");
  }
  return window.__heapTracker;
}

// The first compile loads Babel and Oxc cold.
jest.setTimeout(30_000);

describe("the injected code changes nothing the program does", () => {
  test.each(ENGINES)("%s engine, without and with the runtime", async (engine) => {
    const saved = window.__heapTracker;
    const original = await play(evaluate(PROGRAM));
    expect(original.length).toBeGreaterThan(35);
    const code = await instrument(engine, PROGRAM);
    // Scenario guard: the program really is rewritten.
    expect(code.match(/__heap_(run|enter)\(\(\) => _heap_/g).length).toBeGreaterThan(30);
    const exports = evaluate(code);

    delete window.__heapTracker;
    expect(await play(exports)).toEqual(original);

    window.__heapTracker = saved;
    withRuntime();
    expect(await play(exports)).toEqual(original);
  });

  // webpack / .babelrc: the plugin shares its pass with the presets, which
  // replace nodes it has visited.
  test.each([
    ["current Node", { node: "current" }],
    ["ES5", { ie: "11" }],
  ])("in one Babel pass with the presets (%s)", async (_label, targets) => {
    withRuntime();
    const original = await play(evaluate(PROGRAM, { targets }));
    const instrumented = evaluate(PROGRAM, {
      targets,
      plugins: [[require.resolve("../babel-plugin"), { attribution: true }]],
    });
    expect(instrumented.Card.toString()).toContain("__heap_enter(");
    expect(await play(instrumented)).toEqual(original);
  });
});

describe("the injected code says who is running", () => {
  const SOURCE = `
    import React, { useState } from "react";
    import { who, wait, reject } from "app";
    export function useInner() { useState(0); return () => who("inner"); }
    export function useOuter() { const f = useInner(); return async () => { who("outer"); await wait(); f(); who("outer again"); }; }
    export function Card() {
      const outer = useOuter();
      return {
        sync: () => { who("sync"); outer(); who("after calling outer"); },
        async flow() {
          who("before");
          await wait(); who("after await");
          try { await reject(); } catch { who("in catch"); }
          try { await wait(); throw 0; } catch {} finally { who("in finally"); }
          for (const x of [1]) { await wait(); who("in loop"); }
        },
        async fails() { await wait(); throw new Error("expected"); },
        element: <i />, // JSX: what makes it a component
      };
    }
    export function Plain() { return useInner(); }
  `;

  test.each(ENGINES)("%s engine", async (engine) => {
    withRuntime();
    const { currentOwner } = require("../src/owner");
    const path = () => {
      const names = [];
      for (let o = currentOwner(); o; o = o.parent) names.unshift(o.componentName);
      return names.join(" › ") || "(none)";
    };
    const seen = [];
    const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
    const app = {
      who: (at) => seen.push(`${at}: ${path()}`),
      wait,
      reject: () => Promise.reject(new Error("expected")),
    };
    const { Card, Plain } = evaluate(
      await instrument(engine, SOURCE, { excludeNames: [/^Plain$/] }),
      { app },
    );
    const card = Card({});

    card.sync();
    seen.push(`outside: ${path()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen.splice(0)).toEqual([
      "sync: Card",
      "outer: Card › useOuter",
      "after calling outer: Card",
      "outside: (none)",
      "inner: Card › useOuter › useInner",
      "outer again: Card › useOuter",
    ]);

    await card.flow();
    expect(seen.splice(0)).toEqual([
      "before: Card",
      "after await: Card",
      "in catch: Card",
      "in finally: Card",
      "in loop: Card",
    ]);

    // Nothing is left behind for the code that runs next, even by a failure.
    const failed = card.fails();
    const unrelated = wait().then(() => wait()).then(path);
    await expect(failed).rejects.toThrow("expected");
    expect(await unrelated).toBe("(none)");

    // A hook outside any instrumented component has no parent.
    Plain({})();
    expect(seen.splice(0)).toEqual(["inner: useInner"]);
  });
});

describe("injected in development only", () => {
  const SOURCE = `import React from "react"; export function Card() { return <b onClick={() => 1}/>; }`;
  const compile = (env, options = {}) => {
    const saved = { NODE_ENV: process.env.NODE_ENV, BABEL_ENV: process.env.BABEL_ENV };
    process.env.BABEL_ENV = env;
    try {
      return babel.transformSync(SOURCE, {
        filename: "/app/src/Card.tsx",
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ["jsx"] },
        plugins: [[plugin, options]],
      }).code;
    } finally {
      Object.assign(process.env, saved);
      if (saved.BABEL_ENV === undefined) delete process.env.BABEL_ENV;
    }
  };

  test("Babel plugin: by Babel's environment, unless `attribution: false`", () => {
    expect(compile("development")).toContain("__heap_run(");
    expect(compile("production")).not.toContain("__heap_run(");
    expect(compile("production")).toContain("__heap_useRef(null)");
    expect(compile("test")).not.toContain("__heap_run(");
    expect(compile("development", { attribution: false })).toBe(compile("production"));
  });

  test("engines: off unless the integration says so", async () => {
    for (const engine of ENGINES) {
      expect(await instrument(engine, SOURCE, { attribution: undefined })).not.toContain("__heap_run(");
    }
  });
});
