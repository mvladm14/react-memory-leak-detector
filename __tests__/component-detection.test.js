// Which functions are instrumented (lib/predicates.js), with both engines.
//
// Missing a component means its leaks go unseen. Instrumenting anything else is
// worse: the marker calls hooks, so the function would throw outside a render.

const { createEngine } = require("../lib/engine");
const { oxcAvailable } = require("./oxc-available");

const ENGINES = oxcAvailable ? ["oxc", "babel"] : ["babel"];
const REACT = 'import React, { useEffect } from "react";';

// [what, file, source, names instrumented]
const CASES = [
  // ── Components that render nothing ──
  ["an effect, then `return null`", "A.tsx", `${REACT} export function Analytics() { useEffect(() => {}, []); return null; }`, ["Analytics"]],
  ["no return at all", "A.tsx", `${REACT} export function Analytics() { useEffect(() => {}, []); }`, ["Analytics"]],
  ["only its children", "A.tsx", `${REACT} export const Guard = ({ children }) => { useEffect(() => {}, []); return children; };`, ["Guard"]],
  ["React.useEffect", "A.tsx", `import * as R from "react"; export function Analytics() { R.useEffect(() => {}); return null; }`, ["Analytics"]],
  ["an expression body", "A.tsx", `${REACT} export const Tracker = () => useTracking();`, ["Tracker"]],
  ["memo()", "A.tsx", `${REACT} export const Tracker = React.memo(() => { useEffect(() => {}); return null; });`, ["Tracker"]],
  ["a hook call nested in an expression", "A.tsx", `${REACT} export function Tracker() { if (ready(useTracking().id)) log(); return null; }`, ["Tracker"]],
  ["outside .jsx/.tsx", "analytics.ts", `${REACT} export function Analytics() { useEffect(() => {}, []); return null; }`, ["Analytics"]],
  ["createElement instead of JSX", "card.js", `${REACT} export function Card() { useEffect(() => {}); return React.createElement("p"); }`, ["Card"]],

  // ── Files that never mention react: the automatic JSX runtime needs no import ──
  ["no react import, custom hook, null", "A.tsx", `import { useTracking } from "./t"; export function Tracker() { useTracking(); return null; }`, ["Tracker"]],
  ["no react import, custom hook, JSX", "A.jsx", `import { useUser } from "./user"; export const Card = () => { const u = useUser(); return <p>{u}</p>; };`, ["Card"]],
  ["no react import, in a .ts file: any library may have a useThing()", "setup.ts", `import { useContainer } from "orm"; export function Setup() { useContainer({}); }`, []],
  ["no react import: a `use*` function there may not be a hook", "A.tsx", `export function useThing() { return 1; }`, []],

  // ── As before ──
  ["JSX without hooks", "A.tsx", `${REACT} export const Label = ({ text }) => <b>{text}</b>;`, ["Label"]],
  ["a custom hook", "tick.ts", `${REACT} export function useTick() { useEffect(() => {}); }`, ["useTick"]],

  // ── Not components ──
  ["no hook, no JSX", "A.tsx", `${REACT} export function Format(x) { return String(x); }`, []],
  ["a class, an enum-like object", "A.tsx", `${REACT} export class Store { get() { return 1; } } export const Sizes = { S: 1 };`, []],
  ["methods that are named like hooks", "A.tsx", `${REACT} export function Draw(gl) { gl.useProgram(1); gl["useProgram"](2); }`, []],
  ["a hook call in a function it returns", "A.tsx", `${REACT} export function CreateStore() { return function () { useEffect(() => {}); }; }`, []],
  ["a hook call in a callback", "A.tsx", `${REACT} export const Make = () => register(() => useEffect(() => {}));`, []],
  ["a hook passed, not called", "A.tsx", `${REACT} export const Wrap = () => wrap(useEffect);`, []],
  ["`use` alone isn't a name for a hook", "A.tsx", `${REACT} export function Setup() { use(plugin); user(); }`, []],
  ["a lower-case function that calls a hook", "A.tsx", `${REACT} export function renderless() { useEffect(() => {}); return null; }`, []],
  ["excluded by name", "A.tsx", `${REACT} export function Excluded() { useEffect(() => {}); return null; }`, []],

  // ── Only the one that calls the hook ──
  ["a factory around a component", "A.tsx", `${REACT} export const WithLog = (C) => { const Inner = () => { useEffect(() => {}); return null; }; return Inner; };`, ["Inner"]],
];

describe.each(ENGINES)("%s engine", (engine) => {
  test.each(CASES)("%s (%s)", async (_what, file, source, names) => {
    for (const attribution of [false, true]) {
      const result = await createEngine({
        engine,
        silent: true,
        attribution,
        excludeNames: [/^Excluded$/],
      }).transform(source, `/app/src/${file}`);
      const found = [...(result ? result.code : "").matchAll(/"(\w+)\$Heap"/g)].map((m) => m[1]);
      expect(found).toEqual(names);
      // The hooks it injects are imported, whatever the file imports itself.
      if (names.length) expect(result.code).toMatch(/import .*useRef as __heap_useRef.* from "react"/);
    }
  });
});
