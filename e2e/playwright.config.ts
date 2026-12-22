import { defineConfig, devices } from "@playwright/test";

// The fixture dev server port. Not Vite's default (5173): any Vite app being
// worked on has that one. strictPort in the fixture config makes a clash fail
// loudly rather than silently drifting to another port.
const PORT = Number(process.env.PORT) || 5273;

/** Chromium launch options shared by both projects, plus `extra` args. */
function launchOptions(extra: string[]) {
  return {
    // Optional: a locally installed Chromium, for machines that can't
    // download Playwright's browser. CI uses the Docker image's browser.
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      ...extra,
      // Chromium refuses to run as root (the default user in the container)
      // without this; harmless when run natively as a normal user.
      "--no-sandbox",
      // Containers ship a tiny /dev/shm; without this Chromium can crash.
      "--disable-dev-shm-usage",
    ],
  };
}

export default defineConfig({
  testDir: "./playwright",
  // GC is non-deterministic even when forced; give each spec room to poll.
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: /gc-lag\.spec\.ts$/,
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: launchOptions([
          // Expose window.gc so the runtime's forceGc() can collect
          // deterministically — without it the verdict depends on incidental GC.
          "--js-flags=--expose-gc",
        ]),
      },
    },
    {
      // How users run it: no --expose-gc, so nothing forces a collection and
      // the detector has to cope with garbage-collection lag on its own.
      name: "chromium-no-gc",
      testMatch: /gc-lag\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"], launchOptions: launchOptions([]) },
    },
  ],
  webServer: {
    // Boot the fixture's Vite dev server, or with BUILD=1 build it for
    // production and serve the build. PLUGIN_REACT / HEAP_ENGINE / BUILD are
    // already in the environment (set by run.mjs per combo) and inherited here.
    command: process.env.BUILD
      ? `npm --prefix fixture run build && npm --prefix fixture run preview -- --port ${PORT} --strictPort`
      : `npm --prefix fixture run dev -- --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    // Never test whatever else answers on PORT: it may be another app, or this
    // one with another combo's React and engine. Playwright then says that the
    // port is taken (set PORT to use another).
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
