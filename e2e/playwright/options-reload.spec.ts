import { spawn, type ChildProcess } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

// Changing a runtime option in vite.config must reach the page after a normal
// reload: Vite restarts itself, the browser keeps its cache.
//
// Dev server only. The spec runs a dev server of its own on a config file it
// edits, next to the one playwright.config.ts starts.

const COMBO = `plugin-react ${process.env.PLUGIN_REACT || "v6"} / engine ${
  process.env.HEAP_ENGINE || "auto"
} / React ${process.env.REACT || "18"}${process.env.COMPILER ? " + compiler" : ""}`;

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixture");
const CONFIG = path.join(FIXTURE, "vite.options-reload.config.mjs");
const PORT = (Number(process.env.PORT) || 5173) + 1;

/** The fixture's config, with `warnCooldownMs` (or no runtime option) for the plugin. */
function writeConfig(warnCooldownMs: number | null): void {
  const option = warnCooldownMs === null ? "" : `, warnCooldownMs: ${warnCooldownMs}`;
  writeFileSync(
    CONFIG,
    `import base from "./vite.config.mjs";
import heapMarkers from "react-memory-leak-detector/vite";
const engine = process.env.HEAP_ENGINE || undefined;
export default {
  ...base,
  plugins: [heapMarkers({ engine, silent: true${option} }), ...base.plugins.slice(1)],
  server: { port: ${PORT}, strictPort: true },
  // Its own dependency cache: the main dev server runs on the same root, and
  // two servers sharing one cache overwrite each other's pre-bundled deps.
  cacheDir: "node_modules/.vite-options-reload",
};
`,
  );
}

declare global {
  interface Window {
    __heapTracker?: { getOptions(): Record<string, unknown> };
  }
}

test.describe(`options after a config change — ${COMBO}`, () => {
  test.skip(!!process.env.BUILD, "dev server only");

  let server: ChildProcess | undefined;
  let log = "";
  const restarts = () => (log.match(/server restarted/g) || []).length;

  test.afterEach(() => {
    if (server?.pid && server.exitCode === null) process.kill(-server.pid);
    rmSync(CONFIG, { force: true });
  });

  test("a normal reload picks up a changed runtime option", async ({ page }) => {
    test.setTimeout(180_000);
    writeConfig(31_000);
    server = spawn("npx", ["vite", "--config", CONFIG], {
      cwd: FIXTURE,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout!.on("data", (d) => (log += d));
    server.stderr!.on("data", (d) => (log += d));
    // Our server, not one left over on the port (strictPort would stop ours).
    await expect.poll(() => log, { timeout: 60_000 }).toMatch(/ready in/);

    const warnCooldown = async () => {
      await page.waitForFunction(() => !!window.__heapTracker);
      return page.evaluate(() => window.__heapTracker!.getOptions().warnCooldownMs);
    };
    await page.goto(`http://localhost:${PORT}/defaults.html`);
    expect(await warnCooldown(), COMBO).toBe(31_000);

    // Change the option; then none (the default, 30000); then one again.
    for (const [value, expected] of [
      [32_000, 32_000],
      [null, 30_000],
      [33_000, 33_000],
    ] as const) {
      const before = restarts();
      writeConfig(value);
      await expect.poll(restarts, { timeout: 30_000 }).toBeGreaterThan(before);
      // Normal reloads (no cache bypass) until it shows, or time out: the
      // server may still be re-optimizing dependencies.
      const seen: string[] = [];
      await expect
        .poll(
          async () => {
            let result: unknown;
            try {
              await page.reload();
              result = await warnCooldown();
            } catch (err) {
              result = `error: ${String((err as Error).message).split("\n")[0]}`;
            }
            seen.push(String(result));
            return result;
          },
          {
            timeout: 30_000,
            intervals: [1_000],
            message: () =>
              `after setting ${value}, normal reloads saw: ${seen.join(", ")}\n` +
              `dev server log (tail):\n${log.slice(-1500)} (${COMBO})`,
          },
        )
        .toBe(expected);
    }
  });
});
