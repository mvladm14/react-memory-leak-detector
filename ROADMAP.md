# Roadmap

## Attribution in production

Attribution (README: Finding the cause) runs in development only. Leaks that only
real traffic runs into are still reported without a cause. What it takes:

- **An opt-in of its own**, apart from `production: true`, which promises that
  nothing is patched. Patching `setTimeout`, `addEventListener` and
  `Promise.prototype.then` in users' sessions is a decision to make on purpose.
- **Cost.** Measure with `bench/`. An early prototype, in Chromium: setting and
  clearing a timer took 4 µs instead of 2, adding and removing a listener 4 µs
  instead of 0.6. Every closure call goes through a helper as well.
- **Minifiers.** Check that the injected code survives them (`production.gc.ts`).
- **Sampling.** The runtime has to load before the first screen to see it, and
  today's sampling recipe loads it later.

## Also open

- Components that render no JSX (`return null`) aren't instrumented, so neither
  their leaks nor their registrations are seen.
