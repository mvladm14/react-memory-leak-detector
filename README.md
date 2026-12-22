# react-memory-leak-detector

Spot React memory leaks while you develop — no heap snapshot needed to find out
*that* something leaked.

When a component unmounts but something still holds onto it (a stray timer,
listener, subscription, or closure), you get a **console warning** and a
**leak event** you can forward to your own logger or Sentry. It
also names the likely cause: the timer, listener, promise or observer that was
never cleaned up, and which component or hook registered it. Only components
still in memory after a garbage collection are reported. A component that
was cleaned up correctly but not yet collected isn't (see
[When leaks are reported](#when-leaks-are-reported)). Dev-only by default — it
compiles out of production builds unless you [opt in](#production), to catch
the leaks that only real traffic runs into.

## Install

```bash
npm install --save-dev react-memory-leak-detector
```

Using it [in production](#production) bundles the runtime into your app, which
works from `devDependencies`. If your build installs packages with
`--omit=dev`, install it as a regular dependency instead.

## Setup

Two steps: add the build plugin, then import the runtime on your app's first line.

### 1. Add the plugin

**Vite**

```ts
// vite.config.ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import heapMarkers from "react-memory-leak-detector/vite";

export default defineConfig({
  plugins: [
    heapMarkers(), // list it BEFORE react()
    react(),
  ],
});
```

Dev-only by default, so nothing ships to production (unless you
[opt in](#production)). Works with any
`@vitejs/plugin-react` version (or none). Keep `heapMarkers()` before `react()` —
it warns you at startup if the order is wrong.

**Next.js** — wrap your config:

```ts
// next.config.ts (or next.config.mjs)
import withHeapMarkers from "react-memory-leak-detector/next";

const nextConfig = {
  /* your config */
};

export default withHeapMarkers(nextConfig);
```

No `.babelrc` needed, so Next keeps compiling with SWC (and `next/font` keeps
working). Only the development browser bundle is instrumented: production builds
(unless you [opt in](#production)) and React Server Components are left
untouched. Works with webpack and
Turbopack. On Next 15.x, Turbopack only instruments files marked `"use client"`.
Turbopack on Next 15.2 and earlier isn't supported; use webpack (`next dev`
without `--turbopack`).

**Webpack / Babel** — add the plugin to your Babel config, in development:

```json
// .babelrc
{ "env": { "development": { "plugins": ["react-memory-leak-detector/babel-plugin"] } } }
```

In a Next.js app, use the wrapper above instead. A `.babelrc` replaces Next's
compiler setup: without `"presets": ["next/babel"]` nothing compiles, and under
webpack it turns off SWC, which breaks `next/font`. If you already use Babel
with Next, add the preset and, for the App Router,
`["react-memory-leak-detector/babel-plugin", { "skipServerComponents": true }]`.

### 2. Import the runtime

Make it the **first line** of your app, so it is there before the first screen
renders:

```js
// Vite: your entry file, e.g. src/main.tsx
import "react-memory-leak-detector/runtime";

// Webpack / Babel: your entry file
if (process.env.NODE_ENV === "development") require("react-memory-leak-detector/runtime");
```

**Next.js** — the runtime must load in the browser. With Next 15.3+, put it in
`instrumentation-client.ts` at the project root (next to `app/` or `pages/`):

```ts
// instrumentation-client.ts
import "react-memory-leak-detector/runtime";
```

On older versions, make it the first line of `pages/_app.tsx` (Pages Router) or of
a `"use client"` component rendered by your root layout (App Router).
Don't put it in `app/layout.tsx` itself: that's a Server Component, so the
import never reaches the browser.

That's it. Type declarations are bundled, so TypeScript needs no extra setup.

The Vite plugin and the Next.js wrapper replace the runtime with an empty module
in production builds (unless you [opt in](#production)), so the plain `import`
ships nothing. It does have to resolve, though: if your production build
installs packages with `--omit=dev`, make this one a regular dependency.

Already loading it with `if (import.meta.env.DEV) import("…/runtime")`? That
still works, and leaks are still reported. But it arrives after the first
render, so what the first screen registers [can't be traced](#finding-the-cause)
to a component.

## Getting leaks

On page load the tracker installs. A component is reported once it has been
unmounted for `leakAgeMs` (10 s by default) *and* a garbage collection has run
since without freeing it:

```
[heap-leak] Suspected leak: UserCard — 1 instance(s) unmounted >10s ago still retained after garbage collection (live 1 total). Still active: setInterval (UserCard › usePolling)
```

Any time, run `window.__heapTracker.report()` for a live table of tracked
components:

- **live** — instances still in memory (mounted, or unmounted and not yet collected).
- **stale** — unmounted more than `leakAgeMs` ago and still in memory after a
  garbage collection: something is holding them. These are the ones reported.
- **awaitingGc** — unmounted more than `leakAgeMs` ago, but no garbage
  collection has run since. They may just not have been collected yet, so
  they aren't reported (yet).
- **retainers** — what the stale instances registered and never
  undid (see [Finding the cause](#finding-the-cause)).

### Send leaks to your logger

To handle leaks yourself (a debug overlay, your logger, Sentry), subscribe once,
anywhere after the runtime import:

```ts
window.__heapTracker?.subscribe((event) => {
  // e.g. "leak: UserCard" or "still-running: UserCard"
  Sentry.captureMessage(`${event.type}: ${event.component}`, { extra: event });
});
```

There are two types of event:

| `event.type` | Meaning | Cause, in | Sent |
| --- | --- | --- | --- |
| `"leak"` | Unmounted instances are still in memory after a garbage collection. | `event.retainers` | Again every `warnCooldownMs` (30 s) while it leaks. |
| `"still-running"` | The component was freed, but [something it started still runs](#still-running-after-unmount). | `event.stillRunning` | Once, and again only when there are more. |

Both also have `component`, `stale` and `live` (instance counts), `leakAgeMs` and
`at` (a timestamp). The cause is a list like
`[{ owner: "UserCard › usePolling", kind: "setInterval", count: 1 }]`; see
[Finding the cause](#finding-the-cause). It needs attribution, as do `"still-running"`
events: on in development, [opt-in in production](#production).

`subscribe` returns a function that unsubscribes. Keep the `?.`: the tracker doesn't
exist in production builds that didn't opt in, nor before the runtime has loaded
if you load it with a dynamic `import()` (subscribe from its `.then()` in that case).
`logging: false` silences the console and keeps the events.

## When leaks are reported

The browser frees memory only when its garbage collector runs, and an idle tab
may not run it for a while. Until then, a component that cleaned up correctly
is still in memory just like a leaked one. So the tracker doesn't judge
a component by being in memory `leakAgeMs` after unmount. It waits for the
first *major* (full) garbage collection after that point, and reports the
component only if that collection didn't free it.

Minor collections, which browsers run far more often, don't count. In Chrome
a cleared timer, a removed listener or a cancelled animation frame leaves a
dead record in the browser's own heap that still points at the component, and
minor collections treat it as live. A component that cleaned up correctly
survives them all, until the next major collection frees it.

Warnings can therefore come later than `leakAgeMs`: after the browser's next
major collection, within one sweep (`sweepIntervalMs`, 2 s).
Components waiting for that collection show up as **awaitingGc** in
`report()`. To get a verdict right away:

1. In Chrome DevTools → **Memory**, click **Collect garbage** (the trash-can
   icon).
2. Wait for the next sweep, or run `window.__heapTracker.report()`.

One click judges every component that went stale before it, however many
unmounted since the last collection.

From code (a debug overlay, an automated test), start Chrome with
`--js-flags="--expose-gc"` and call `window.__heapTracker.forceGc()`, which
collects and re-sweeps in one step.

Right after the page loads, the first verdicts also wait until the tracker has
seen the browser collect garbage twice, usually within seconds.

A reported component is really being held, though not always by a bug.
Something may keep it on purpose (a cache), or React may (see
[Compatibility](#compatibility)). The heap snapshot below shows what.

## Finding the cause

### What is still active

The runtime keeps a ledger of every timer, animation frame,
event listener, promise, `await` and observer, with the component or hook that
registered it. A leak is reported with the entries its instances never undid:

```
Suspected leak: UserCard — … Still active: setInterval (UserCard › usePolling)
```

That is the likely cause, and usually the whole story: clear that interval when
the component unmounts. In leak events and `report()` it is
`retainers: [{ owner, kind, detail, count }]`, `detail` being what it is attached
to (`"resize" on window`), and `count` the total over all the stale instances.

With several entries, clean up all of them: any one can hold the component by
itself, and it is reported until the last of those is gone. (The list is what is
still active, which needn't all hold the component. An entry that doesn't is
reported as [still running](#still-running-after-unmount) once the others are
fixed.) An empty list means none of these hold the component:
look for a store, a cache or a module-level variable, with a heap snapshot
(below). `window.__heapTracker.registrations()` lists the whole ledger, mounted
components included.

Ownership follows the work. If an effect calls a library, which adds a listener,
which starts a timer once connected, the timer is your component's.

### Still running after unmount

A timer can outlive its component without holding it in memory:

```jsx
function startPolling(id) {            // outside the component
  setInterval(() => fetch(`/api/${id}`), 5000);
}
useEffect(() => { startPolling(id) }, [id]); // no cleanup
```

The callback uses nothing of the component, so the component is freed and isn't
a leak. But every visit adds a poller that never stops. These get a warning
of their own:

```
[heap-leak] Still running after unmount: UserCard — setInterval ×3 (UserCard). The component unmounted >10s ago and was freed, but nothing stopped this
```

and an [event](#send-leaks-to-your-logger) of type `"still-running"`. Stop the timer
when the component unmounts, as you would for a leak.

Sometimes it is on purpose (a token refresh that should run for good), so each is
reported once, and again only when there are more of them. A listener that
subscribes later is told what was found before. In `report()`, such a component has
a row with `stillRunning`, even if no instance of it is in memory.

### What the ledger can't see

- **Class components** aren't instrumented at all.
- **`await` inside `node_modules`.** What a library registers after its first
  `await` has no owner. In your own components and hooks, `await` is followed.
- **Other ways to subscribe**: `socket.onmessage = …`, a store's `subscribe`.
  They still show up as leaks, with an empty `retainers`.
- **Library components mounted inside `flushSync`** by your event handler count
  as the component the handler belongs to.

All of this is on in development, and in production if you [opt in](#production). To
do it, the plugin makes every closure in a component run through a small
helper, and the runtime patches the browser's registration
functions (`setTimeout`, `addEventListener`, `Promise.prototype.then`, …). They
keep behaving as before. `attribution: false` turns it off in the plugin; leaks
are then reported without a cause.

### With a heap snapshot

Type a component's name into **Filter by class** to see both what is
left of it and what it left behind: `UserCard$Heap`, one per instance in memory, and
`UserCard$setInterval`, one per interval it started that is still active (likewise
`$addEventListener`, `$await`, …). Expand one of these for its `callback`, with a link
to the source. That works for timers that outlived their component, too, when there
is no `UserCard$Heap` any more. (`heapTrackerCallback`, among the retainers, is the
detector's own wrapper around the callback.)

In Chrome DevTools → Memory, take a snapshot and filter for
`ComponentName$Heap`:

![Heap snapshot: LeakyTimeout$Heap instances retained, with the Retainers panel showing a DOMTimer holding them](docs/leaky-timeout-heapsnapshot.png)

Each row is a leaked instance. Select one and read the **Retainers** panel
bottom-up to see what's holding it — here a `DOMTimer`, i.e. an uncleared
`setTimeout`/`setInterval`. Clean it up on unmount and the instances disappear.

## Production

Development only finds the leaks you click your way into. Production traffic
runs every route, every edge case and tabs that stay open for days, so it finds
more. Opt in with `production`:

```ts
// vite.config.ts
heapMarkers({
  production: {
    attribution: true, // leaks name their cause, as in development
    sampleRate: 0.1,   // in 10% of page loads
    logging: false,    // events only: nothing in your users' consoles
  },
})
```

With Next.js, pass the same as `withHeapMarkers(nextConfig, { production: { … } })`.
The app's first line stays as it is, `import "react-memory-leak-detector/runtime"`.
[Subscribe](#send-leaks-to-your-logger) after it to send the events somewhere you'll
see them.

All three options can be left out, and `production: true` is short for none of them: every page
load, with console warnings, and without attribution. The other
[runtime options](#configuration) can be set in there as well, for production only.

- **`sampleRate`** is drawn once per page load, when the runtime loads. In a page load
  that is left out, the runtime installs nothing: `window.__heapTracker` is
  undefined, and no function is patched. To decide yourself, set
  `window.__heapTrackerOptions = { sampleRate: 1 }` in a `<script>` before the app's,
  for your own staff, say.
- **`attribution`** is separate because of what it does in your users' browsers: in the
  sampled page loads, the runtime patches `setTimeout`, `setInterval`,
  `requestAnimationFrame`, `addEventListener`, `Promise.prototype.then`, the
  observers and their counterparts, like error trackers do. Without it,
  nothing is patched, and leaks are reported without `retainers`.
  `"still-running"` events need it, too. What it reports are names from your source, and
  what a listener or observer is attached to, including an element's `id`
  (`"click" on <div#menu>`). Mind that if your ids hold personal data.

<details>
<summary>With the Babel plugin alone (webpack, no Next.js)</summary>

Add the plugin to the Babel config your production build uses, and choose the runtime
in your entry file:

```json
{
  "env": {
    "development": { "plugins": ["react-memory-leak-detector/babel-plugin"] },
    "production": { "plugins": [["react-memory-leak-detector/babel-plugin", { "attribution": true }]] }
  }
}
```

```js
window.__heapTrackerOptions = { logging: process.env.NODE_ENV === "development" };
if (process.env.NODE_ENV === "development") require("react-memory-leak-detector/runtime");
else if (Math.random() < 0.1) require("react-memory-leak-detector/runtime-with-attribution");
```

Without attribution, leave out `"attribution": true` and use
`react-memory-leak-detector/runtime` in production as well.

</details>

What changes in production:

- **Names survive minification.** Events and warnings carry the names from
  your source (`UserCard`, not `t`), and heap snapshots of a production build
  still list `UserCard$Heap`. Tested with the minifiers of webpack (terser),
  Vite (esbuild; Oxc from Vite 8) and Next.js (SWC), and with React's
  production build.
- **Verdicts wait for the browser's own collections.** Your users don't click
  **Collect garbage**, so a leak is reported after the first major garbage
  collection the browser runs once the component has been unmounted for
  `leakAgeMs` (see [When leaks are reported](#when-leaks-are-reported)). A
  tab in use runs them regularly.
- **Cost.** Every instrumented component and custom-hook call runs one
  extra `useRef` and `useEffect`, in every page load. Measured on a production
  build ([bench/](bench/README.md), a 4-core VM): about 1–2.4 µs more per
  instance to mount (4–7 µs with 4× CPU throttling), under 1 µs to re-render
  or unmount, and about 0.4 kB of memory while mounted. Sampled page loads
  pay 1.5–3.5 µs (13–21 µs throttled) and 0.1 kB more per instance,
  plus a sweep every `sweepIntervalMs` (2 s): 2–4 ms per 10,000 tracked
  instances. Sampling limits the runtime's part, not the first. Run the
  benchmark on your own app's shape and hardware to judge.

  Attribution adds nothing measurable to page loads that are left out. In sampled
  ones it adds about 1 µs per instance to mount and 0.3 µs to re-render (5 and 3 µs
  throttled), and in Chromium and Safari 1–6 µs to each timer, listener or promise
  callback that a component registers (up to 30 µs in Firefox). The runtime is
  2.7 kB gzipped, 5.2 kB with attribution.
- **Older browsers.** The runtime needs `WeakRef` and `FinalizationRegistry`
  (Chrome 84, Firefox 79, Safari 14.1). Where they're missing it installs
  nothing, `window.__heapTracker` stays undefined, and the app runs as usual.

The detector's end-to-end tests, production builds included, run in Chromium.

## Configuration

All options are optional. The common ones, passed to the plugin:

```ts
heapMarkers({
  leakAgeMs: 10000,   // ms unmounted before a garbage collection can get it reported
  logging: true,      // console warnings on/off
  trackHooks: true,   // also track custom hooks, not just components
  excludeNames: [/^useTranslation$/], // component/hook names to skip entirely
});
```

With Next.js, pass the same options as the second argument:
`withHeapMarkers(nextConfig, { leakAgeMs: 5000 })`.

Runtime options (`leakAgeMs`, `logging`, `suspectThreshold`, `sweepIntervalMs`,
`warnCooldownMs`) can also be set in the app, before the runtime loads
(`window.__heapTrackerOptions = { leakAgeMs: 5000 }`) or live
(`window.__heapTracker.configure({ leakAgeMs: 5000 })`). Each source overrides
the ones before it:

1. the defaults
2. the plugin's options
3. `window.__heapTrackerOptions`
4. `configure()`

So what the app sets always wins, even over options that reach the runtime
later, e.g. with a lazily loaded chunk. `window.__heapTracker.getOptions()`
returns the options in effect.

The Vite plugin and the Next.js wrapper compile the plugin's runtime options
into the runtime, once. (The Vite plugin then also excludes the runtime from
the dev server's dependency pre-bundling, so it can reach it.) The Babel plugin
can't reach the runtime, so it adds a small block to each instrumented file,
and the first one to run applies it.

## Compatibility

| React feature                                              | Status                                                                              |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| React 17 / 18 / 19 function components & hooks             | ✅ (React 17 root unmounts: see below)                                               |
| Concurrent rendering, Suspense, StrictMode (React 18 / 19) | ✅                                                                                   |
| SSR (effects no-op server-side)                            | ✅                                                                                   |
| React Compiler (1.0)                                       | ✅ compiled as usual; see below                                                      |
| `<Activity mode="hidden">` (React 19.2+)                   | ⚠️ hidden components are reported as leaks; see below                               |
| React Server Components                                    | ✅ skipped by the Next.js wrapper; ⚠️ Babel plugin: use `skipServerComponents: true` |
| Production builds (minified)                               | ✅ opt-in, see [Production](#production)                                             |
| Class components                                           | ❌ not instrumented (PRs welcome)                                                    |

**React Compiler.** Instrumented components and hooks compile as usual. The
compiler normally moves closures that use nothing from the component (an empty
event handler, say) out to module scope. With the Vite plugin and the Next.js
wrapper, the instrumentation runs first and keeps such closures in the
component, so a missing cleanup is still reported. With the Babel plugin in the
same Babel config as the compiler, the compiler runs first: those closures stay
hoisted, no longer hold the component, and aren't reported.

**React 17: unmounting a whole root.** After `ReactDOM.unmountComponentAtNode`,
React 17 can keep that root's last tree in memory until it next renders
something (seen under StrictMode and after a Suspense retry). Its components
are then reported even though they cleaned up, and a forced garbage collection
doesn't clear them; any later React render does. Components removed from an
app that stays mounted, the normal case, aren't affected, and neither is
React 18+.

**`<Activity mode="hidden">`.** Hiding runs a component's effect cleanups but
keeps it in memory, which looks exactly like a leak: once hidden for longer than
`leakAgeMs` and through a garbage collection, it's reported, and that clears
when it's shown again. List such
components in `excludeUnmountTracking` to stop this. They stay searchable in
heap snapshots, but are never reported, leaked or not.

<details>
<summary>Advanced — all options, API, engines, and how it works</summary>

### All plugin options

```ts
heapMarkers({
  // ── build-time: what gets instrumented ──
  include: /\.[tj]sx?$/,              // files to process
  excludeNames: [/^useTranslation$/], // names that skip ALL instrumentation
  excludeUnmountTracking: [],         // names that keep the heap marker but skip
                                      //   the unmount effect — use for components
                                      //   under <Activity mode="hidden">, whose
                                      //   cleanup fires while still alive
  trackHooks: true,                   // false = components only
  skipServerComponents: false,        // true = skip files without "use client" (RSC)
  attribution: true,                  // false = report leaks without their cause, in
                                      //   development (see Finding the cause)
  production: false,                  // Vite / Next.js: also instrument production
                                      //   builds (see Production). true, or:
  // production: {
  //   attribution: false,            //   true = leaks name their cause there too
  //   sampleRate: 1,                 //   share of page loads to track, 0 to 1
  //   logging, leakAgeMs, …          //   runtime options, for production only
  // },

  // ── runtime: how leaks are judged/reported (see Configuration) ──
  logging: true,                      // false = track silently, no console warnings
  leakAgeMs: 10000,                   // unmounted this long, then still in memory
                                      //   after a garbage collection = "stale"
  suspectThreshold: 1,                // min stale instances before warning/event
  sweepIntervalMs: 2000,              // how often the sweep runs (ms, > 0;
                                      //   Infinity = effectively never)
  warnCooldownMs: 30000,              // min gap between warnings for the same component
});
```

Runtime options can also be set before load (`window.__heapTrackerOptions = { … }`,
e.g. at the top of `main.tsx`) or live (`window.__heapTracker.configure({ … })`),
both overriding the plugin's (see [Configuration](#configuration)).

### `window.__heapTracker` API

| Call | Purpose |
| ---- | ------- |
| `report()` | `console.table` of every component with live instances; also returns the array. |
| `subscribe(fn)` | Listen for [leak events](#send-leaks-to-your-logger); returns an unsubscribe function. |
| `registrations()` | Every active timer, listener, promise and observer, and who registered it (with attribution). |
| `configure(opts)` | Update runtime options (e.g. `{ logging: false }`). Overrides every other source. |
| `getOptions()` | The runtime options in effect. |
| `sweep()` | Force an immediate sweep (otherwise every `sweepIntervalMs`). |
| `forceGc()` | `window.gc?.()` + re-sweep, to get a verdict without waiting for the browser to collect. Needs Chrome started with `--js-flags="--expose-gc"`. |

### Engines (Vite plugin and Next.js wrapper)

The Vite plugin and the Next.js wrapper inject markers with **Oxc** by default
and fall back to **Babel** automatically if `oxc-parser` can't load — you
normally don't touch this. `oxc-parser` is an optional dependency that needs
Node ^20.19 or >=22.12; the Babel fallback needs `@babel/core` installed
(Next.js apps often don't have it). If neither works, you get one error
explaining both. Force one with `heapMarkers({ engine: "oxc" })` or `"babel"`. The Babel
engine parses with Babel and reads no project config, so non-default syntax
(decorators, `using`, import attributes) needs its parser opted in, e.g.
`heapMarkers({ engine: "babel", parserPlugins: ["decorators-legacy"] })`; the Oxc
engine parses these natively. `oxc-parser` needs Node ^20.19 or >=22.12.

TypeScript option types are exported as `HeapMarkersOptions`
(`/babel-plugin`), `HeapMarkersViteOptions` (`/vite`) and
`HeapMarkersNextOptions` (`/next`).

### How it works

1. The plugin tags every component/hook with a uniquely-named marker —
   searchable as `ComponentName$Heap` in heap snapshots — and injects a synthetic
   `useEffect` that reports mount/unmount.
2. The runtime holds each marker in a `WeakRef` + `FinalizationRegistry` and
   sweeps periodically.
3. When components have been unmounted for `leakAgeMs`, the runtime releases
   a *witness*: an object it has held long enough to be in the old
   generation, which only a major garbage collection frees. Nothing else
   references it.
4. Witness gone but marker still reachable → a major collection ran and
   something kept the component: warning + event. Both still there → no
   major collection yet, so no verdict (**awaitingGc**). See
   [When leaks are reported](#when-leaks-are-reported).

</details>

## License

MIT
