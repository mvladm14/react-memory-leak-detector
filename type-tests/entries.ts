/**
 * Consumer-style type test. This file is never run or bundled — it exists so
 * `npm run typecheck` compiles the package's hand-written `.d.ts` files the way
 * a real consumer would import them (with `skipLibCheck: false`, so the
 * declaration files themselves are checked, not just their usage). It mirrors
 * the imports documented in the README; if any of those stop type-checking,
 * this fails in CI instead of in someone's editor.
 */
import type { HeapMarkersOptions } from "../babel-plugin";
import babelPluginHeapMarkers from "../babel-plugin";
import type { HeapMarkersViteOptions } from "../vite";
import heapMarkers from "../vite";
import type { Plugin } from "vite";
import type { HeapMarkersNextOptions } from "../next";
import withHeapMarkers from "../next";

// The runtime augments `Window` and exports its option/event types.
import type {
  HeapTrackerOptions,
  LeakEvent,
  RegistrationRow,
  Retainer,
} from "../dist/runtime";
// README "Import the runtime": a plain import, before everything else.
import "../dist/runtime";

// Babel plugin options (README: `import type { HeapMarkersOptions }`).
const babelOpts: HeapMarkersOptions = {
  include: /\.[tj]sx?$/,
  excludeNames: [/^useTranslation$/],
  trackHooks: true,
  attribution: false,
  leakAgeMs: 10000,
};
void babelPluginHeapMarkers;

// Vite plugin options extend the Babel options and add Vite-specific fields.
const viteOpts: HeapMarkersViteOptions = {
  ...babelOpts,
  engine: "oxc",
  exclude: /node_modules/,
  apply: "serve",
  production: true,
  silent: false,
  parserPlugins: ["decorators-legacy"],
};

// The Vite plugin returns a real Vite `Plugin`.
const plugin: Plugin = heapMarkers(viteOpts);
void plugin;

// README "Production": one setup for development and production.
void heapMarkers({ production: { attribution: true, sampleRate: 0.1, logging: false } });
void withHeapMarkers({}, { production: { attribution: true, sampleRate: 0.1 } });
// @ts-expect-error — not an option for production builds
void heapMarkers({ production: { trackHooks: false } });

// Next.js wrapper: options extend the Babel options; the config type flows
// through unchanged (object form and `(phase, ctx) => config` form).
const nextOpts: HeapMarkersNextOptions = {
  ...babelOpts,
  engine: "babel",
  exclude: /generated/,
  production: true,
  silent: true,
};
interface MyNextConfig {
  reactStrictMode?: boolean;
  images?: { unoptimized?: boolean };
}
const nextConfig: MyNextConfig = { reactStrictMode: true };
const wrappedConfig: MyNextConfig = withHeapMarkers(nextConfig, nextOpts);
void wrappedConfig;
const wrappedFn: (phase: string) => Promise<MyNextConfig> = withHeapMarkers(
  (phase: string): MyNextConfig => ({ reactStrictMode: phase !== "x" }),
);
void wrappedFn;
void withHeapMarkers.withHeapMarkers({}, { leakAgeMs: 5000 });
// @ts-expect-error — unknown option
withHeapMarkers({}, { notAnOption: true });

// Runtime globals are typed (no ambient shim needed).
const runtimeOpts: Partial<HeapTrackerOptions> = { leakAgeMs: 5000, logging: false };
if (typeof window !== "undefined") {
  window.__heapTrackerOptions = runtimeOpts;
  const unsubscribe = window.__heapTracker?.subscribe((event: LeakEvent) => {
    void event.component;
    void event.stale;
  });
  void unsubscribe;
  // README: check which options are in effect.
  const effective: HeapTrackerOptions | undefined = window.__heapTracker?.getOptions();
  void effective;
}

// README "Finding the cause".
window.__heapTracker?.subscribe((event) => {
  const first: Retainer | undefined = event.retainers?.[0];
  void `${first?.kind} ${first?.detail ?? ""} ${first?.owner} ${first?.count}`;
});
window.__heapTracker?.subscribe((event: LeakEvent) => {
  if (event.type === "still-running") {
    event.stillRunning?.forEach((r: Retainer) => void `${r.owner} ${r.kind} ${r.count}`);
  }
});
void window.__heapTracker?.report().map((row) => row.stillRunning?.length);
const ledger: RegistrationRow[] | undefined = window.__heapTracker?.registrations();
void ledger?.map((r) => r.ownerState === "freed");

// The earlier setup: subscribe once the dynamic import has resolved.
// `window.__heapTracker` is typed optional, so the README's `?.` form is what
// type-checks under strict TS (a bare `window.__heapTracker.subscribe` would
// not, and would throw at runtime before the import resolves).
declare const DEV: boolean;
if (DEV) {
  import("../dist/runtime").then(() => {
    window.__heapTracker?.subscribe((event) => console.log("leak", event));
  });
}

// README "Getting leaks": the Sentry-style subscriber, with an unsubscribe.
declare const Sentry: {
  captureMessage(message: string, context: { extra: unknown }): void;
};
const unsubscribeSentry = window.__heapTracker?.subscribe((event) => {
  // { component, stale, live, leakAgeMs, at }
  Sentry.captureMessage(`heap-leak:${event.component}`, { extra: event });
});
void unsubscribeSentry;
