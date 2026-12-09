// The production minifiers of the bundlers this package supports, for the
// production suites (production.gc.ts, production-late.gc.ts):
//
//   terser   — webpack's default (TerserPlugin), also Vite's `minify: "terser"`
//   esbuild  — Vite's default through Vite 7
//   swc      — Next.js's default
//   oxc      — Rolldown's, the default of Vite 8+
//
// Each runs with compression and mangling on. oxc-minify needs Node ^20.19 ||
// >=22.12, so on older Node its cases are skipped; any other load failure throws.

import { spawnSync } from "child_process";

export type MinifierName = "terser" | "esbuild" | "swc" | "oxc";

export type Minify = (code: string) => Promise<string>;

function nodeSupportsOxc(): boolean {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major === 20) return minor >= 19;
  if (major === 22) return minor >= 12;
  return major >= 23;
}

export const MINIFIERS: MinifierName[] = nodeSupportsOxc()
  ? ["terser", "esbuild", "swc", "oxc"]
  : ["terser", "esbuild", "swc"];

/** Run the esbuild CLI: its JS API can't run in Jest's jsdom environment. */
export function runEsbuild(args: string[], input?: string): string {
  const result = spawnSync(require.resolve("esbuild/bin/esbuild"), args, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`esbuild ${args.join(" ")} failed: ${result.stderr || result.error}`);
  }
  return result.stdout;
}

// Loaded with import(): oxc-minify is ESM-only.
export async function loadMinifier(name: MinifierName): Promise<Minify> {
  switch (name) {
    case "terser": {
      const terser = await import("terser");
      return async (code) =>
        (await terser.minify(code, { compress: { passes: 2 }, mangle: true })).code!;
    }
    case "esbuild":
      return async (code) => runEsbuild(["--minify", "--loader=js"], code);
    case "swc": {
      const swc = await import("@swc/core");
      return async (code) =>
        (await swc.minify(code, { compress: { passes: 2 }, mangle: true })).code;
    }
    case "oxc": {
      // The Node entry, by path: Jest's jsdom environment resolves the
      // package's "browser" condition, its WASM build.
      const oxc = await import("oxc-minify/index.js");
      return async (code) => {
        const result = await oxc.minify("module.js", code, {
          compress: true,
          mangle: true,
        });
        if (result.errors.length) {
          throw new Error(`oxc-minify: ${JSON.stringify(result.errors)}`);
        }
        return result.code;
      };
    }
    default:
      throw new Error(`unknown minifier ${name as string}`);
  }
}
