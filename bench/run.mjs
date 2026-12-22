// What the detector costs a production build. See README.md.
//
// 1. Builds + packs the detector and installs the tarball into bench/ (as the
//    e2e harness does), unless SKIP_INSTALL=1.
// 2. Builds app/ for production once per variant (app/vite.config.mjs), and
//    measures the JavaScript each one ships.
// 3. Serves the builds and drives them in headless Chromium: in each round,
//    every page variant in a rotating order, each in a fresh browser context,
//    so drift on the machine spreads over all of them. Per visit: warm-up,
//    then mount, update, unmount and churn timings, JS heap, and (with the
//    runtime) sweep time.
// 4. Prints medians over the rounds, with the cost relative to the baseline,
//    and writes every sample to results/.
//
// Environment:
//   ROUNDS=10        rounds (each visits every variant once)
//   ROWS=1000        rows mounted (10 instrumented units each)
//   CHURN_ROWS=100   rows per mount/unmount cycle in the churn test
//   CYCLES=20        churn cycles
//   ITERATIONS=7     mount → updates → unmount samples per visit (medians)
//   THROTTLE=1       CPU slowdown (Chrome DevTools' throttling; 4 ≈ a mid-range phone)
//   APP_EFFECTS=1    give the app's own Row and Cell components a trivial
//                    useEffect (see app/src/Table.tsx); default: none
//   REACT=19         React major to install (18 or 19)
//   SKIP_INSTALL=1   reuse the installed detector and dependencies
//   CHROMIUM_PATH=…  a local Chromium (otherwise `npx playwright-core install chromium`)

import { execSync } from "node:child_process";
import { createServer } from "node:http";
import { gzipSync, brotliCompressSync } from "node:zlib";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BENCH = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(BENCH, "..");
const APP = path.join(BENCH, "app");

const num = (name, fallback) => Number(process.env[name] || fallback);
const ROUNDS = num("ROUNDS", 10);
const ROWS = num("ROWS", 1000);
const CHURN_ROWS = num("CHURN_ROWS", 100);
const CYCLES = num("CYCLES", 20);
const THROTTLE = num("THROTTLE", 1);
const REACT = String(process.env.REACT || "19");
const APP_EFFECTS = process.env.APP_EFFECTS === "1";
const ITERATIONS = num("ITERATIONS", 7); // mount/update/unmount samples per visit
const UPDATES = 3; // updates per iteration
const SWEEPS = 5;

const sh = (cmd, cwd, env) =>
  execSync(cmd, { cwd, stdio: "inherit", env: { ...process.env, ...env } });

// ── 1. Install ──────────────────────────────────────────────────────────────

const tarball = () =>
  readdirSync(BENCH).find((f) => /^react-memory-leak-detector-.*\.tgz$/.test(f));

if (!process.env.SKIP_INSTALL) {
  console.log("→ Building + packing the detector…");
  sh("npm run build", ROOT);
  for (const f of readdirSync(BENCH)) if (f.endsWith(".tgz")) rmSync(path.join(BENCH, f));
  sh(`npm pack --pack-destination "${BENCH}"`, ROOT);
  console.log(`→ Installing the benchmark's dependencies (React ${REACT})…`);
  sh("npm install --no-audit --no-fund", BENCH);
  sh(
    `npm install --no-save --no-audit --no-fund react@^${REACT} react-dom@^${REACT} "${path.join(BENCH, tarball())}"`,
    BENCH,
  );
}
const reactVersion = JSON.parse(
  readFileSync(path.join(BENCH, "node_modules/react/package.json"), "utf8"),
).version;

// ── 2. Build ────────────────────────────────────────────────────────────────

const BUILDS = ["baseline", "full", "attribution", "components-only", "no-effect"];
for (const build of BUILDS) {
  console.log(`→ vite build (${build})`);
  sh(`npx vite build --config "${path.join(APP, "vite.config.mjs")}"`, BENCH, {
    BENCH_BUILD: build,
  });
}

/** JS the build ships, split into the app and the runtime's chunk(s). */
function bundleSize(build) {
  const dir = path.join(APP, "dist", build, "assets");
  const size = { app: { raw: 0, gzip: 0, brotli: 0 }, runtime: { raw: 0, gzip: 0, brotli: 0 } };
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const buf = readFileSync(path.join(dir, file));
    // The runtime is loaded with import(), so it has a chunk of its own.
    const part = buf.includes("tracker installed") ? size.runtime : size.app;
    part.raw += buf.length;
    part.gzip += gzipSync(buf, { level: 9 }).length;
    part.brotli += brotliCompressSync(buf).length;
  }
  return size;
}
const sizes = Object.fromEntries(BUILDS.map((b) => [b, bundleSize(b)]));

// ── 3. Serve + drive ────────────────────────────────────────────────────────

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  let file = path.join(APP, "dist", decodeURIComponent(url.pathname));
  if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!file.startsWith(path.join(APP, "dist")) || !existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, resolve));
const BASE = `http://localhost:${server.address().port}`;

const VARIANTS = [
  { name: "baseline", build: "baseline", runtime: false },
  { name: "full", build: "full", runtime: false },
  { name: "full + runtime", build: "full", runtime: true },
  { name: "attribution, left out", build: "attribution", runtime: true, sampleRate: 0 },
  { name: "attribution + runtime", build: "attribution", runtime: true },
  { name: "components-only", build: "components-only", runtime: false },
  { name: "no-effect", build: "no-effect", runtime: false },
];

const { chromium } = await import("playwright-core");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const browserVersion = browser.version();

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function visit(variant) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const cdp = await context.newCDPSession(page);
  await page.goto(`${BASE}/${variant.build}/`);
  await page.waitForFunction(() => !!window.bench);
  if (variant.runtime && !(await page.evaluate((rate) => window.bench.loadRuntime(rate), variant.sampleRate))) {
    throw new Error("the runtime did not install, or not stay out");
  }
  if (THROTTLE > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });
  const heap = async () => {
    for (let i = 0; i < 2; i++) await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Runtime.getHeapUsage")).usedSize;
  };

  // Warm-up: let V8 optimize the same code paths in every variant.
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) {
      window.bench.mount(200);
      window.bench.update(200);
      window.bench.unmount();
    }
  });

  // Timings: ITERATIONS × (mount, UPDATES × update, unmount), medians.
  const timings = await page.evaluate(
    ({ rows, iterations, updates }) => {
      const b = window.bench;
      const t = { mount: [], update: [], unmount: [] };
      for (let i = 0; i < iterations; i++) {
        t.mount.push(b.mount(rows));
        for (let u = 0; u < updates; u++) t.update.push(b.update(rows));
        t.unmount.push(b.unmount());
      }
      return t;
    },
    { rows: ROWS, iterations: ITERATIONS, updates: UPDATES },
  );
  const churn = median(
    await page.evaluate(
      ({ rows, cycles }) => [0, 1, 2].map(() => window.bench.churn(rows, cycles)),
      { rows: CHURN_ROWS, cycles: CYCLES },
    ),
  );

  // Memory: JS heap with the rows mounted (after an update, so both React
  // fiber trees are populated), over the empty page, after full collections.
  const heapEmpty = await heap();
  const tracked = await page.evaluate((rows) => {
    window.bench.mount(rows);
    window.bench.update(rows);
    return window.bench.tracked();
  }, ROWS);
  const heapMounted = await heap();
  let sweep = null;
  if (variant.runtime && variant.sampleRate !== 0) {
    sweep = median(
      await page.evaluate((n) => {
        const out = [];
        for (let i = 0; i < n; i++) out.push(window.bench.sweep());
        return out;
      }, SWEEPS),
    );
  }
  await page.evaluate(() => window.bench.unmount());
  await context.close();
  if (errors.length) throw new Error(`${variant.name}: page errors: ${errors.join("; ")}`);
  return {
    mount: median(timings.mount),
    update: median(timings.update),
    unmount: median(timings.unmount),
    churn,
    heap: heapMounted - heapEmpty,
    sweep,
    tracked,
  };
}

console.log(
  `\n→ ${ROUNDS} rounds × ${VARIANTS.length} variants: ${ROWS} rows (${ROWS * 10} instrumented units), ` +
    `React ${reactVersion}, CPU throttle ${THROTTLE}×, app effects: ${APP_EFFECTS ? "yes" : "none"}\n`,
);
const samples = Object.fromEntries(VARIANTS.map((v) => [v.name, []]));
for (let round = 0; round < ROUNDS; round++) {
  // Rotate the order, so no variant always runs first (or last).
  const order = VARIANTS.map((_, i) => VARIANTS[(i + round) % VARIANTS.length]);
  for (const variant of order) samples[variant.name].push(await visit(variant));
  process.stdout.write(`  round ${round + 1}/${ROUNDS} done\n`);
}
await browser.close();
server.close();

// ── 4. Report ───────────────────────────────────────────────────────────────

const units = ROWS * 10;
const med = (name, key) => median(samples[name].map((s) => s[key]));
const base = (key) => med("baseline", key);
const pct = (v, b) => `${v >= b ? "+" : ""}${(((v - b) / b) * 100).toFixed(1)}%`;
const ms = (v) => `${v.toFixed(1)} ms`;

const lines = [];
const out = (s = "") => lines.push(s);
out(
  `## Results: React ${reactVersion}, ${ROWS} rows = ${units} instrumented units, CPU throttle ${THROTTLE}×, ` +
    `app's own effects: ${APP_EFFECTS ? "Row and Cell" : "none"}, ${ROUNDS} rounds (medians)`,
);
out();
out(`Chromium ${browserVersion}, ${os.cpus()[0].model} × ${os.cpus().length}, Node ${process.version}.`);
out();
out("| variant | mount | update (re-render all) | unmount | churn (" + `${CYCLES}× mount+unmount ${CHURN_ROWS} rows, median of 3) | JS heap, ${ROWS} rows mounted |`);
out("| --- | --- | --- | --- | --- | --- |");
for (const v of VARIANTS) {
  const cell = (key, fmt) => {
    const value = med(v.name, key);
    return v.name === "baseline" ? fmt(value) : `${fmt(value)} (${pct(value, base(key))})`;
  };
  out(
    `| ${v.name} | ${cell("mount", ms)} | ${cell("update", ms)} | ${cell("unmount", ms)} | ${cell("churn", ms)} | ${cell("heap", (b) => `${(b / 1048576).toFixed(2)} MB`)} |`,
  );
}
out();
out("Per instrumented unit (component instance or custom-hook call), vs the baseline:");
out();
out("| variant | mount | update | unmount | memory |");
out("| --- | --- | --- | --- | --- |");
for (const v of VARIANTS.slice(1)) {
  const n = v.name === "components-only" ? ROWS * 5 : units;
  const per = (key) => ((med(v.name, key) - base(key)) * 1000) / n;
  out(
    `| ${v.name} (${n} units) | ${per("mount").toFixed(2)} µs | ${per("update").toFixed(2)} µs | ${per("unmount").toFixed(2)} µs | ${((med(v.name, "heap") - base("heap")) / n).toFixed(0)} B |`,
  );
}
for (const name of ["full + runtime", "attribution + runtime"]) {
  const sweep = median(samples[name].map((s) => s.sweep));
  out();
  out(
    `Runtime sweep with ${units} tracked instances (${name}): ${ms(sweep)} per sweep, ` +
      `${((sweep / 2000) * 100).toFixed(2)}% of one core at the default 2 s interval.`,
  );
}
out();
out("Shipped JavaScript (app code, excluding the runtime's own chunk):");
out();
out("| build | raw | gzip | brotli |");
out("| --- | --- | --- | --- |");
const kb = (b) => `${(b / 1024).toFixed(1)} kB`;
for (const b of BUILDS) {
  const s = sizes[b].app;
  const d = (k) => (b === "baseline" ? "" : ` (+${kb(s[k] - sizes.baseline.app[k])})`);
  out(`| ${b} | ${kb(s.raw)}${d("raw")} | ${kb(s.gzip)}${d("gzip")} | ${kb(s.brotli)}${d("brotli")} |`);
}
for (const b of ["full", "attribution"]) {
  const rt = sizes[b].runtime;
  out(`| runtime chunk (${b}) | ${kb(rt.raw)} | ${kb(rt.gzip)} | ${kb(rt.brotli)} |`);
}

const report = lines.join("\n");
console.log(`\n${report}\n`);
mkdirSync(path.join(BENCH, "results"), { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const file = path.join(
  BENCH,
  "results",
  `${stamp}-react${REACT}-throttle${THROTTLE}${APP_EFFECTS ? "-app-effects" : ""}.json`,
);
writeFileSync(
  file,
  JSON.stringify(
    {
      config: { ROUNDS, ROWS, CHURN_ROWS, CYCLES, ITERATIONS, THROTTLE, APP_EFFECTS, reactVersion, browserVersion },
      sizes,
      samples,
      report,
    },
    null,
    2,
  ),
);
console.log(`All samples: ${path.relative(process.cwd(), file)}`);
