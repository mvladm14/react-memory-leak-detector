const heapMarkersVite = require("../vite");
const { oxcAvailable } = require("./oxc-available");

// The default engine is Oxc; where oxc-parser isn't installable (Node < 20.19,
// e.g. the CI Node 18 leg) the plugin falls back to Babel, so tests that assert
// Oxc-specific behavior at default options are gated to skip there.
const itOxc = oxcAvailable ? it : it.skip;

// The Vite `transform` hook never references `this`, so we can call it plainly
// without binding a Rollup plugin context.
function transform(plugin, code, id) {
  return plugin.transform(code, id);
}

const COMPONENT = `
  import React from "react";
  function MyComponent() {
    const handleClick = () => {
      console.log("clicked");
    };
    return <div onClick={handleClick}>Hello</div>;
  }
`;

describe("react-memory-leak-detector/vite", () => {
  // What Vite's `configResolved` tells the plugin about this run.
  const resolveFor = (plugin, command, isProduction = command === "build") =>
    plugin.configResolved({ command, isProduction, plugins: [plugin] });
  const RUNTIME = "/app/node_modules/react-memory-leak-detector/dist/heap-markers-runtime.js";

  it("exposes a pre-enforced Vite plugin that leaves production builds alone", async () => {
    const plugin = heapMarkersVite();
    expect(plugin.name).toBe("react-memory-leak-detector");
    expect(plugin.enforce).toBe("pre");
    // Dev-only by default: it runs in a build, but only to empty the runtime.
    resolveFor(plugin, "build");
    expect(await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx")).toBeNull();
    for (const id of [RUNTIME, RUNTIME.replace(".js", "-with-attribution.js"), RUNTIME.replace(/\//g, "\\")]) {
      expect(await transform(plugin, "import './runtime.js';", id)).toEqual({
        code: "export {};\n",
        map: null,
      });
    }
    // `production: false` is the same.
    const off = heapMarkersVite({ production: false });
    resolveFor(off, "build");
    expect(await transform(off, COMPONENT, "/app/src/MyComponent.tsx")).toBeNull();
    resolveFor(plugin, "serve");
    expect(await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx")).not.toBeNull();
    expect(await transform(plugin, "import './runtime.js';", RUNTIME)).toBeNull();
  });

  it("with `production: true`, instruments `vite build` and keeps the runtime", async () => {
    const plugin = heapMarkersVite({ production: true, silent: true });
    expect(plugin).not.toHaveProperty("apply");
    resolveFor(plugin, "build");
    const built = await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx");
    expect(built.code).toContain("MyComponent$Heap");
    expect(built.code).not.toContain("__heap_run("); // no attribution
    expect((await transform(plugin, "…", RUNTIME)).code).toBe('import "./runtime.js";\n');
    // An explicit `apply` still wins.
    expect(heapMarkersVite({ production: true, apply: "build" }).apply).toBe("build");
  });

  describe("production: { … }", () => {
    const resolved = (command) => (options) => {
      const plugin = heapMarkersVite({ silent: true, ...options });
      resolveFor(plugin, command);
      return plugin;
    };
    const build = resolved("build");
    const serve = resolved("serve");
    const PLACEHOLDER =
      "/app/node_modules/react-memory-leak-detector/dist/heap-markers-plugin-options.js";
    const optionsIn = async (plugin) => {
      const result = await transform(plugin, "export default null;", PLACEHOLDER);
      return result && JSON.parse(result.code.replace(/^export default |;\n$/g, ""));
    };

    it("attribution: in builds too, injected code and runtime alike", async () => {
      for (const engine of oxcAvailable ? ["oxc", "babel"] : ["babel"]) {
        const plugin = build({ engine, production: { attribution: true } });
        const { code } = await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx");
        expect(code).toContain("__heap_run(() => _heap_, ");
        expect((await transform(plugin, "…", RUNTIME)).code).toBe(
          'import "./attribution.js";\nimport "./runtime.js";\n',
        );
      }
      // An object alone is the same as `true`.
      const { code } = await transform(build({ production: {} }), COMPONENT, "/app/src/A.tsx");
      expect(code).toContain("MyComponent$Heap");
      expect(code).not.toContain("__heap_run(");
    });

    it("is independent of `attribution`, which is the dev server's", async () => {
      const options = { attribution: false, production: { attribution: true } };
      const dev = await transform(serve(options), COMPONENT, "/app/src/MyComponent.tsx");
      expect(dev.code).not.toContain("__heap_run(");
      const prod = await transform(build(options), COMPONENT, "/app/src/MyComponent.tsx");
      expect(prod.code).toContain("__heap_run(");
    });

    it("runtime options: for builds only, over the general ones", async () => {
      const options = {
        leakAgeMs: 5000,
        production: { logging: false, sampleRate: 0.1, leakAgeMs: 9000 },
      };
      expect(await optionsIn(build(options))).toEqual({
        logging: false,
        leakAgeMs: 9000,
        sampleRate: 0.1,
      });
      expect(await optionsIn(serve(options))).toEqual({ leakAgeMs: 5000 });
      // The dev server needs no special treatment for options it doesn't have.
      const onlyProduction = { production: { sampleRate: 0.1 } };
      expect(await optionsIn(serve(onlyProduction))).toBeNull();
      expect(serve(onlyProduction).config()).toBeUndefined();
      expect(await optionsIn(build(onlyProduction))).toEqual({ sampleRate: 0.1 });
    });
  });

  it("doesn't warn about plugin order in a build it leaves alone", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const react = { name: "vite:react-babel", transform() {} };
    const resolve = (options, command) => {
      const plugin = heapMarkersVite(options);
      plugin.configResolved({ command, isProduction: command === "build", plugins: [react, plugin] });
      return warn.mock.calls.splice(0).length;
    };
    expect(resolve({}, "build")).toBe(0);
    expect(resolve({}, "serve")).toBe(1);
    expect(resolve({ production: true }, "build")).toBe(1);
    warn.mockRestore();
  });

  it("attribution: in the dev server, unless turned off", async () => {
    const dev = async (options, ...resolved) => {
      const plugin = heapMarkersVite({ silent: true, ...options });
      resolveFor(plugin, ...resolved);
      return (await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx")).code;
    };
    expect(await dev({}, "serve")).toContain("__heap_run(() => _heap_, ");
    expect(await dev({ engine: "babel" }, "serve")).toContain("__heap_run(() => _heap_, ");
    expect(await dev({ attribution: false }, "serve")).not.toContain("__heap_run(");
    // `vite --mode production`: the runtime resolved there has none either.
    expect(await dev({}, "serve", true)).not.toContain("__heap_run(");
  });

  it("instruments the same way with `production: true`", async () => {
    const dev = await transform(heapMarkersVite({ silent: true }), COMPONENT, "/app/src/MyComponent.tsx");
    const prod = await transform(
      heapMarkersVite({ silent: true, production: true }),
      COMPONENT,
      "/app/src/MyComponent.tsx",
    );
    expect(prod.code).toBe(dev.code);
  });

  it("also exposes a `default` (ESM interop)", () => {
    expect(heapMarkersVite.default).toBe(heapMarkersVite);
  });

  it("injects heap markers into a .tsx component", async () => {
    const plugin = heapMarkersVite();
    const result = await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain('[Symbol.toStringTag]: "MyComponent$Heap"');
    expect(result.code).toContain("const _heap_ = __heap_useRef(null);");
    expect(result.code).toContain(
      'window.__heapTracker.track(_heap_m_, "MyComponent")',
    );
    // nested closure capture
    expect(result.code).toContain("_heap_ && 0;");
    expect(result.code).toContain('console.log("clicked");');
  });

  it("preserves JSX and TS (does not transform them — the React plugin does)", async () => {
    const plugin = heapMarkersVite();
    const tsx = `
      import React from "react";
      const Card = (props: { title: string }) => {
        return <div className="card">{props.title}</div>;
      };
    `;
    const result = await transform(plugin, tsx, "/app/src/Card.tsx");
    // JSX left intact (no _jsx/_jsxDEV runtime calls emitted here)
    expect(result.code).toContain('<div className="card">');
    expect(result.code).not.toMatch(/_?jsxDEV|_?jsxs?\(/);
    // TS type annotation preserved for the downstream transformer
    expect(result.code).toContain("title: string");
    expect(result.code).toContain("Card$Heap");
  });

  it("returns a sourcemap", async () => {
    const plugin = heapMarkersVite();
    const result = await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx");
    expect(result.map).toBeTruthy();
    expect(result.map.mappings).toEqual(expect.any(String));
  });

  it("skips node_modules, non-JS/TS files, and files without react", async () => {
    const plugin = heapMarkersVite();
    expect(
      await transform(plugin, COMPONENT, "/app/node_modules/pkg/index.tsx"),
    ).toBeNull();
    expect(
      await transform(plugin, "body { color: red; }", "/app/src/styles.css"),
    ).toBeNull();
    expect(
      await transform(plugin, "export const x = 1;", "/app/src/util.ts"),
    ).toBeNull();
  });

  it("returns null for react files it doesn't actually instrument", async () => {
    const plugin = heapMarkersVite();
    // Imports react but has no component/hook to mark — Babel would re-print it,
    // so the plugin must short-circuit rather than emit an untouched round-trip.
    const noComponents = `
      import { createContext } from "react";
      export const Ctx = createContext(null);
    `;
    expect(
      await transform(plugin, noComponents, "/app/src/context.tsx"),
    ).toBeNull();
  });

  it("honors a custom `exclude`", async () => {
    const plugin = heapMarkersVite({ exclude: /MyComponent/ });
    expect(
      await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx"),
    ).toBeNull();
  });

  itOxc("parses decorators natively (default Oxc engine — no parserPlugins needed)", async () => {
    const decorated = `
      import React from "react";
      function deco(target) { return target; }
      @deco
      class Thing {}
      function MyComp() {
        return <div />;
      }
    `;
    // The default engine is Oxc, which parses TS/JSX/decorators natively, so no
    // `parserPlugins` opt-in is required (unlike the Babel engine).
    const result = await transform(heapMarkersVite(), decorated, "/app/src/Thing.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain("MyComp$Heap");
  });

  it("strips Vite's query suffix before matching", async () => {
    const plugin = heapMarkersVite();
    const result = await transform(
      plugin,
      COMPONENT,
      "/app/src/MyComponent.tsx?v=abc123",
    );
    expect(result).not.toBeNull();
    expect(result.code).toContain("MyComponent$Heap");
  });

  describe("runtime options (logging, leakAgeMs, …)", () => {
    const OPTIONS_MODULE =
      "/app/node_modules/react-memory-leak-detector/dist/heap-markers-plugin-options.js";

    it("are compiled into the runtime's options module, once", async () => {
      const plugin = heapMarkersVite({ silent: true, leakAgeMs: 5000, logging: false });
      // Dev requests carry a version query.
      const result = await transform(plugin, "export default null;", `${OPTIONS_MODULE}?v=1a2b`);
      expect(result.code).toBe('export default {"logging":false,"leakAgeMs":5000};\n');
      // Served unbundled in dev, or the transform would never see it.
      expect(plugin.config()).toEqual({
        optimizeDeps: { exclude: ["react-memory-leak-detector"] },
      });
    });

    it("are not injected into instrumented files", async () => {
      const plugin = heapMarkersVite({ silent: true, leakAgeMs: 5000 });
      const result = await transform(plugin, COMPONENT, "/app/src/MyComponent.tsx");
      expect(result.code).toContain('[Symbol.toStringTag]: "MyComponent$Heap"');
      expect(result.code).not.toMatch(/__heapTracker\w*Options|5000/);
    });

    it("leave the runtime alone when none differ from the defaults", async () => {
      const plugin = heapMarkersVite({ silent: true, leakAgeMs: 10000, logging: true });
      expect(plugin.config).toBeUndefined();
      expect(await transform(plugin, "export default null;", OPTIONS_MODULE)).toBeNull();
    });
  });

  it("honors a custom `apply`", () => {
    expect(heapMarkersVite({ apply: "build" }).apply).toBe("build");
  });

  describe("plugin-ordering guard (configResolved)", () => {
    // @vitejs/plugin-react v5's `vite:react-babel` compiles JSX in its own
    // transform hook; v6's does it via Vite core and has no transform hook.
    const reactV5 = { name: "vite:react-babel", transform: { handler() {} } };
    const reactV6 = { name: "vite:react-babel" };

    function warnedFor(plugins) {
      const spy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const self = plugins.find((p) => p.name === "react-memory-leak-detector");
      self.configResolved({ plugins });
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      return calls > 0;
    }

    it("warns when a JSX-compiling React plugin (v5) is ordered before it", () => {
      const self = heapMarkersVite();
      expect(warnedFor([reactV5, self])).toBe(true);
    });

    it("stays quiet when ordered before the React plugin (correct order)", () => {
      const self = heapMarkersVite();
      expect(warnedFor([self, reactV5])).toBe(false);
    });

    it("stays quiet on v6 (no transform hook — ordering is harmless)", () => {
      const self = heapMarkersVite();
      expect(warnedFor([reactV6, self])).toBe(false);
    });
  });
});
