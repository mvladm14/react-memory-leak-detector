/**
 * @jest-environment node
 */
// Runs in the `node` environment (not jsdom): Vite bundles esbuild, which
// throws "Buffer.from('') instanceof Uint8Array is false" under jsdom's patched
// globals. This suite drives Vite's build/transform pipeline and needs no DOM.
//
// End-to-end integration against a REAL Vite instance (not just calling the
// plugin's transform hook directly). Proves two things the unit tests can only
// assert indirectly:
//   1. Markers are injected through Vite's actual dev pipeline (createServer +
//      transformRequest), ahead of the JSX transform.
//   2. A production build that didn't opt in gets no markers, and no runtime.
//
// `vite` is ESM-only, so it's loaded via dynamic import() inside each test
// (works on every supported Node, unlike a top-level require). The engine is
// left at its default: on Node <20.19 (no oxc-parser) it falls back to Babel,
// but either engine injects the same markers, so these tests need no gate.
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const heapMarkers = require("../vite");

const ROOT = path.resolve(__dirname, "fixtures/vite-app");

describe("react-memory-leak-detector/vite — real Vite integration", () => {
  it("injects markers during dev (createServer + transformRequest)", async () => {
    const { createServer } = await import("vite");
    const server = await createServer({
      configFile: false,
      root: ROOT,
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false },
      optimizeDeps: { noDiscovery: true, include: [] },
      plugins: [heapMarkers({ silent: true })],
    });
    try {
      const result = await server.transformRequest("/Widget.tsx");
      expect(result).not.toBeNull();
      // Marker injected before Vite's own JSX transform ran.
      expect(result.code).toContain("Widget$Heap");
      // The nested `function handleClick()` declaration was captured (F2), and
      // runs as its component: attribution is on in the dev server.
      expect(result.code).toMatch(/function handleClick\(\) \{\s*return __heap_run\(\(\) => _heap_, /);
      // Sanity: this really is our component's code.
      expect(result.code).toContain("widget-marker-probe");
    } finally {
      await server.close();
    }
  }, 30000);

  it("does NOT inject markers into a production build", async () => {
    const { build } = await import("vite");
    const output = await build({
      configFile: false,
      root: ROOT,
      logLevel: "silent",
      plugins: [heapMarkers({ silent: true })],
      build: {
        write: false,
        minify: false,
        rollupOptions: {
          input: path.join(ROOT, "Widget.tsx"),
          // Keep the entry's exports so the never-rendered component isn't
          // tree-shaken away — otherwise "component present" is vacuously true.
          preserveEntrySignatures: "strict",
        },
      },
    });
    const outputs = Array.isArray(output) ? output : [output];
    const code = outputs
      .flatMap((o) => o.output)
      .filter((chunk) => chunk.type === "chunk")
      .map((chunk) => chunk.code)
      .join("\n");
    // The component IS in the bundle...
    expect(code).toContain("widget-marker-probe");
    // ...but no markers: the plugin only instruments the dev server's modules.
    expect(code).not.toContain("$Heap");
  }, 60000);

  // README: the app imports the runtime on its first line, unconditionally.
  // Resolved like an installed package, through the real "exports" map.
  it.each([
    ["not opted in: the import leaves nothing behind", {}, false, false],
    ["opted in: the detector, without attribution", { production: true }, true, false],
    [
      "opted in to attribution: both, and the options for builds",
      { production: { attribution: true, sampleRate: 0.25 } },
      true,
      true,
    ],
  ])("production build, %s", async (_label, options, ships, attribution) => {
    const { build } = await import("vite");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heap-vite-"));
    const installed = path.join(dir, "node_modules", "react-memory-leak-detector");
    fs.mkdirSync(installed, { recursive: true });
    const root = path.resolve(__dirname, "..");
    fs.copyFileSync(path.join(root, "package.json"), path.join(installed, "package.json"));
    execFileSync(process.execPath, [
      require.resolve("typescript/bin/tsc"),
      "-p", path.join(root, "tsconfig.json"),
      "--outDir", path.join(installed, "dist"),
    ]);
    fs.writeFileSync(
      path.join(dir, "main.js"),
      'import "react-memory-leak-detector/runtime";\nconsole.log("app-probe");\n',
    );
    // As on the command line; Jest's NODE_ENV=test isn't a production build.
    const { NODE_ENV } = process.env;
    process.env.NODE_ENV = "production";
    try {
      const output = await build({
        configFile: false,
        root: dir,
        logLevel: "silent",
        plugins: [heapMarkers({ silent: true, ...options })],
        build: { write: false, minify: false, rollupOptions: { input: path.join(dir, "main.js") } },
      });
      const code = [output].flat().flatMap((o) => o.output).map((c) => c.code).join("\n");
      expect(code).toContain("app-probe");
      expect(code.includes("__heapTracker")).toBe(ships);
      expect(/requestIdleCallback/.test(code) && /enterHook/.test(code)).toBe(attribution);
      expect(/sampleRate"?: 0?\.25/.test(code)).toBe(attribution);
    } finally {
      process.env.NODE_ENV = NODE_ENV;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
