# Benchmark: what the detector costs a production build

`node bench/run.mjs` measures, on a production build (Vite 8, minified, React's
production build) in headless Chromium:

- **shipped JavaScript**: the app's, and the runtime's own chunk;
- **render time**: mounting, re-rendering and unmounting a table, and route
  changes ("churn": mounting and unmounting a smaller table in a loop);
- **memory**: JS heap with the table mounted, after full garbage collections;
- **the runtime's own work**: one sweep over every tracked instance.

The app (`app/src/Table.tsx`) is ordinary React code: rows and cells with
state, callbacks, a memoized value and custom hooks. Each row has **10
instrumented units**, a unit being what the plugin instruments: a component
instance or a custom-hook call (`Row`, `useRowLabel`, 4 × `Cell`, 4 × `useCell`).
1,000 rows, the default, are 10,000 units.

## Variants

The same source, built five ways (`app/vite.config.mjs`), visited seven ways:

| variant | what it is |
| --- | --- |
| `baseline` | no detector |
| `full` | `heapMarkers({ production: true })`, runtime not loaded: what every session pays |
| `full + runtime` | the same build with the runtime loaded: what a sampled page load pays |
| `attribution, left out` | `production: { attribution: true }`, runtime loaded, but this page load left out by `sampleRate` |
| `attribution + runtime` | the same build, in a sampled page load |
| `components-only` | `trackHooks: false` (5 units per row) |
| `no-effect` | markers without the unmount effect (`excludeUnmountTracking` on every name): isolates what the `useEffect` costs |

Each round visits every variant, in a rotating order, each in a fresh browser
context. Per visit: a warm-up, then 7 × (mount, 3 updates, unmount), 3 churn
runs, heap and sweep measurements. The report gives medians over the visits'
medians; `results/` keeps every sample. Every timing is one synchronous commit
(`flushSync`), and includes the passive effects (the page checks React ran
them inside it).

## Run it

```bash
node bench/run.mjs                           # React 19, 10 rounds
REACT=18 node bench/run.mjs                  # React 18
THROTTLE=4 SKIP_INSTALL=1 node bench/run.mjs # CPU 4× slower (≈ a mid-range phone)
APP_EFFECTS=1 SKIP_INSTALL=1 node bench/run.mjs  # the app's components have effects too
ROWS=300 ROUNDS=3 node bench/run.mjs         # quicker
```

Needs Node ≥20.19 and a Chromium: `npx playwright-core install chromium`, or
`CHROMIUM_PATH=/path/to/chrome`. Without `SKIP_INSTALL=1`, it builds and packs
the detector and installs the tarball first. A run takes a few minutes.

Absolute times depend on the machine; compare variants within one run. Run to
run, on a noisy machine, the percentages moved by up to about ±10 points; the
per-unit memory stayed within a few bytes.

## Reading the results

- **Percentages depend on the app.** React skips its passive-effect phase for
  subtrees without effects. In the default app, nothing has an effect, so the
  detector's effect adds a whole phase: the worst case. With
  `APP_EFFECTS=1`, mount takes longer to begin with and the same added cost is
  a smaller share. The per-unit costs carry over to other apps better.
- **Estimate for your app**: multiply the per-unit costs by the number of
  instrumented component instances and hook calls mounted at once, or mounted
  by one navigation.

## Reference results

Eight 10-round runs on one machine (Chromium 153, a 4-core 2.6 GHz Xeon VM,
React 18.3 and 19.3, November 2026). Timings are per instrumented unit, as
the range over the runs; on this VM single runs moved by up to ±20 %, so
only costs that showed in every run are listed. Memory and code size were
stable to a few bytes.

| cost per unit | every session (`full`) | plus, with the runtime loaded |
| --- | --- | --- |
| mount | 1–2.4 µs (6–7 µs at 4× throttle) | +1.5–3.5 µs (+13–21 µs at 4×) |
| update (re-render) | 0–0.8 µs | ~0 |
| unmount | 0.3–0.4 µs (0.7–2 µs at 4×) | +0.2–0.9 µs |
| memory while mounted | 400–430 B (of which ~107 B marker and ref, the rest the effect) | +~115 B |
| code | ~125 B minified, ~13 B gzipped per instrumented function | 1.9 kB gzipped runtime chunk |

Sweep: 1.5–3.8 ms per 10,000 tracked instances (16–20 ms at 4× throttle),
every 2 s while the tab is visible.

**Attribution** (Chromium 156, React 19.3, December 2026; one 8-round run, one of 6 rounds
at 4× throttle, one of 6 with `APP_EFFECTS=1`), per unit, next to the variants above:

| | mount | update | unmount | memory |
| --- | --- | --- | --- | --- |
| `full` | 1.3 µs (6.2 at 4×) | 0.3 µs (2.2) | 0.5 µs (2.7) | 428 B |
| `attribution, left out` | 1.3 µs (3.8) | 0.6 µs (2.3) | 0.3 µs (2.6) | 427 B |
| `full + runtime` | 4.7 µs (23) | 0.6 µs (2.4) | 1.1 µs (4.6) | 549 B |
| `attribution + runtime` | 5.7 µs (28) | 0.9 µs (5.3) | 1.0 µs (5.0) | 550 B |

A page load that is left out is no slower than `full` without the runtime, although
every closure runs through a helper: the runtime defines `window.__heapTracker` as
undefined there, and reading that is several times faster than finding that the
property is missing.

In the default app (no effects of its own) that made mounting 40–67 % slower
and the JS heap with the table mounted 73 % larger; with the app's own effects
(`APP_EFFECTS=1`), mount overhead ranged from noise to +18 %, heap +55 %.
