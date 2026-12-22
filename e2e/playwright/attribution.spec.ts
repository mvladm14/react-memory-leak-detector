import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

// Attribution in a real browser: who registered what is still there. The page
// is e2e/fixture/attribution.html; the components are in
// fixture/src/attribution/scenarios.tsx.

const COMBO = `plugin-react ${process.env.PLUGIN_REACT || "v6"} / engine ${
  process.env.HEAP_ENGINE || "auto"
} / React ${process.env.REACT || "18"}${process.env.COMPILER ? " + compiler" : ""}${
  process.env.BUILD ? ` / production build (${process.env.BUILD})` : ""
}`;

async function open(page: Page, query = ""): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(`/attribution.html${query}`);
  await page.waitForFunction(() => !!window.__attribution);
  return errors;
}

/** `owner: kind detail ×count`, sorted. */
const text = (rows: Array<{ owner: string; kind: string; detail?: string; count?: number }> = []) =>
  rows
    .map((r) => `${r.owner}: ${r.kind}${r.detail ? ` ${r.detail}` : ""}${r.count ? ` ×${r.count}` : ""}`)
    .sort();

/** Mount and unmount a scenario, then what was reported. */
async function visit(page: Page, name: string, times = 1) {
  return page.evaluate(
    async ([scenario, n]) => {
      const a = window.__attribution!;
      a.leaks.length = 0;
      a.orphans.length = 0;
      await a.visit(scenario as never, n as number);
      await a.settle();
      return { leaks: [...a.leaks], orphans: [...a.orphans] };
    },
    [name, times] as const,
  );
}

if (process.env.BUILD && process.env.BUILD !== "attribution") {
  test(`production builds ship no attribution — ${COMBO}`, async ({ page }) => {
    await open(page);
    const state = await page.evaluate(() => ({
      detector: typeof window.__heapTracker?.report,
      registrations: window.__heapTracker?.registrations(),
      native: [setInterval, EventTarget.prototype.addEventListener, Promise.prototype.then].map((f) =>
        /\[native code\]/.test(Function.prototype.toString.call(f)),
      ),
    }));
    expect(state, COMBO).toEqual({
      detector: "function",
      registrations: [],
      native: [true, true, true],
    });
    const { leaks } = await visit(page, "LeakInterval");
    const leak = leaks.find((l) => l.component === "LeakInterval");
    expect(leak, `still detected (${COMBO})`).toBeDefined();
    expect(leak!.retainers, COMBO).toBeUndefined();
  });
} else {
  test.describe(`attribution — ${COMBO}`, () => {
    test("the first screen's registrations are in the ledger", async ({ page }) => {
      await open(page);
      const rows = await page.evaluate(() => window.__heapTracker!.registrations());
      expect(text(rows), COMBO).toEqual(["App: setInterval"]);
      expect(rows[0].ownerState).toBe("mounted");
    });

    // [scenario, component reported, what it must blame]
    const LEAKS: Array<[string, string, string[]]> = [
      ["LeakInterval", "LeakInterval", ["LeakInterval: setInterval ×1"]],
      ["LeakInNestedHook", "useTick", ["LeakInNestedHook › useClock › useTick: setInterval ×1"]],
      ["LeakListener", "LeakListener", ['LeakListener: addEventListener "resize" on window ×1']],
      ["LeakFrameLoop", "LeakFrameLoop", ["LeakFrameLoop: requestAnimationFrame ×1"]],
      ["LeakPromise", "LeakPromise", ["LeakPromise: promise ×2"]],
      ["LeakAwait", "LeakAwait", ["LeakAwait: await ×1"]],
      ["LeakAfterAwait", "LeakAfterAwait", ["LeakAfterAwait: setInterval ×1"]],
      [
        "LeakInLibrary",
        "LeakInLibrary",
        ['LeakInLibrary: addEventListener "open" on EventTarget ×1', "LeakInLibrary: setInterval ×1"],
      ],
      [
        "LeakRendersNothing",
        "LeakRendersNothing",
        ['LeakRendersNothing: addEventListener "keydown" on document ×1'],
      ],
      ["LeakObserver", "LeakObserver", ["LeakObserver: ResizeObserver on <body> ×1"]],
    ];
    for (const [scenario, component, expected] of LEAKS) {
      test(`${scenario}: the leak names its cause`, async ({ page }) => {
        const errors = await open(page);
        const warnings: string[] = [];
        page.on("console", (msg) => {
          if (msg.type() === "warning") warnings.push(msg.text());
        });
        const { leaks, orphans } = await visit(page, scenario);
        const leak = leaks.find((l) => l.component === component);
        expect(leak, `${component} reported (${COMBO})`).toBeDefined();
        expect(text(leak!.retainers), COMBO).toEqual(expected);
        expect(orphans, `not also reported as an orphan (${COMBO})`).toEqual([]);
        const owner = expected[0].split(":")[0];
        expect(
          warnings.some((w) => w.includes(`Suspected leak: ${component} `) && w.includes(`(${owner})`)),
          `the warning names it (${COMBO}): ${warnings.join("\n")}`,
        ).toBe(true);
        expect(errors).toEqual([]);
      });
    }

    test("an event handler's registration belongs to its component", async ({ page }) => {
      await open(page);
      await page.evaluate(() => window.__attribution!.mount("LeakFromClick"));
      await page.getByTestId("start").click();
      await page.getByTestId("start").click();
      const { leaks } = await page.evaluate(async () => {
        await window.__attribution!.mount(null);
        await window.__attribution!.settle();
        return { leaks: [...window.__attribution!.leaks] };
      });
      const leak = leaks.find((l) => l.component === "LeakFromClick");
      expect(text(leak?.retainers), COMBO).toEqual(["LeakFromClick: setInterval ×2"]);
    });

    // Several leaks in one component, fixed one after the other.
    test.describe("several retainers", () => {
      const INTERVAL = "LeakSeveral: setInterval ×1";
      const RESIZE = 'LeakSeveral: addEventListener "resize" on window ×1';
      const HOTKEY = 'LeakSeveral › useHotkey: addEventListener "keydown" on document ×1';

      /** A visit on a fresh page, with these cleanups in place. */
      async function visitFixed(page: Page, scenario: string, fixes: string[], times = 1) {
        await open(page);
        await page.evaluate((names) => {
          names.forEach((name) => window.__attribution!.fixed.add(name));
        }, fixes);
        return visit(page, scenario, times);
      }

      test("one event lists them all, with the hook that registered one", async ({ page }) => {
        const warnings: string[] = [];
        page.on("console", (msg) => {
          if (msg.type() === "warning") warnings.push(msg.text());
        });
        const { leaks } = await visitFixed(page, "LeakSeveral", [], 2);
        const leak = leaks.filter((l) => l.component === "LeakSeveral").at(-1);
        expect(leak?.stale, COMBO).toBe(2);
        // Counted over all the instances.
        expect(text(leak?.retainers), COMBO).toEqual(
          [INTERVAL, RESIZE, HOTKEY].map((r) => r.replace("×1", "×2")).sort(),
        );
        // The listener is the component's own callback: it holds the component,
        // not the hook that registered it, which was freed.
        expect([...new Set(leaks.map((l) => l.component))], COMBO).toEqual(["LeakSeveral"]);
        const warning = warnings.find((w) => w.includes("Suspected leak: LeakSeveral "));
        for (const part of ["setInterval", '"resize" on window', '"keydown" on document']) {
          expect(warning, COMBO).toContain(part);
        }
      });

      // Each of them is a real retainer: the only one left still leaks it.
      for (const [fixes, left] of [
        [["resize", "hotkey"], INTERVAL],
        [["interval", "hotkey"], RESIZE],
        [["interval", "resize"], HOTKEY],
      ] as Array<[string[], string]>) {
        test(`with ${fixes.join(" and ")} fixed, it still leaks, and only the other is listed`, async ({
          page,
        }) => {
          const { leaks } = await visitFixed(page, "LeakSeveral", fixes);
          const leak = leaks.find((l) => l.component === "LeakSeveral");
          expect(text(leak?.retainers), COMBO).toEqual([left]);
        });
      }

      test("with all of them fixed, nothing is reported", async ({ page }) => {
        const { leaks, orphans } = await visitFixed(page, "LeakSeveral", [
          "interval",
          "resize",
          "hotkey",
        ]);
        expect([leaks, orphans], COMBO).toEqual([[], []]);
      });

      // The list is what is still active, which needn't all hold the component.
      // Whatever doesn't is reported as still running once the rest is fixed.
      test("what doesn't hold the component is listed too, and outlives the fix", async ({ page }) => {
        const before = await visitFixed(page, "LeakBesidePolling", []);
        expect(
          text(before.leaks.find((l) => l.component === "LeakBesidePolling")?.retainers),
          COMBO,
        ).toEqual([
          'LeakBesidePolling: addEventListener "resize" on window ×1',
          "LeakBesidePolling: setInterval ×1",
        ]);
        expect(before.orphans, COMBO).toEqual([]);

        const after = await visitFixed(page, "LeakBesidePolling", ["resize"]);
        expect(after.leaks, COMBO).toEqual([]);
        expect(text(after.orphans), COMBO).toEqual(["LeakBesidePolling: setInterval ×1"]);
      });
    });

    const ORPHANS: Array<[string, string]> = [
      ["OrphanModuleFunction", "OrphanModuleFunction: setInterval ×3"],
      ["OrphanHelper", "OrphanHelper: setInterval ×3"],
      ["OrphanTimeoutChain", "OrphanTimeoutChain: setTimeout ×3"],
      ["OrphanListener", 'OrphanListener: addEventListener "resize" on window ×3'],
    ];
    for (const [scenario, expected] of ORPHANS) {
      test(`${scenario}: still running after its component was freed`, async ({ page }) => {
        await open(page);
        const { leaks, orphans } = await visit(page, scenario, 3);
        // Reported as the count grows; the last one has them all.
        expect(text(orphans).at(-1), COMBO).toBe(expected);
        expect(orphans.length, `each count once (${COMBO})`).toBeLessThanOrEqual(3);
        expect(leaks.filter((l) => l.component === scenario), `no leak event (${COMBO})`).toEqual([]);
        // True, not just plausible: its callback does run.
        const ran = await page.evaluate(async (name) => {
          const { runs } = window.__attribution!;
          runs[name] = 0;
          window.dispatchEvent(new Event("resize"));
          await new Promise((resolve) => setTimeout(resolve, 200));
          return runs[name];
        }, scenario);
        expect(ran, COMBO).toBeGreaterThanOrEqual(3);
      });
    }

    test("a listener that subscribes after the fact is told what still runs", async ({ page }) => {
      await open(page);
      await visit(page, "OrphanHelper", 3);
      const events = await page.evaluate(async () => {
        const late: Array<{ type: string; component: string }> = [];
        window.__heapTracker!.subscribe((e) => late.push(e));
        await window.__attribution!.settle(2);
        return late.map((e) => `${e.type} ${e.component}`);
      });
      expect(events, COMBO).toEqual(["still-running OrphanHelper"]);
    });

    // What is reported can be found in a heap snapshot under the reported name,
    // also when nothing of the component is left.
    test("a heap snapshot lists what is still active by its owner's name", async ({ page }) => {
      await open(page);
      await visit(page, "OrphanHelper", 3);
      await visit(page, "LeakListener", 2);
      await visit(page, "LeakAwait");
      await visit(page, "CleansUp", 3);

      const cdp = await page.context().newCDPSession(page);
      const chunks: string[] = [];
      cdp.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) => chunks.push(chunk));
      await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
      const { snapshot, nodes, edges, strings } = JSON.parse(chunks.join(""));
      const { node_fields: nf, node_types, edge_fields: ef } = snapshot.meta;
      const nameOf = (node: number) => strings[nodes[node + nf.indexOf("name")]];
      const isObject = (node: number) => node_types[0][nodes[node + nf.indexOf("type")]] === "object";

      const registrations = new Set<number>();
      const heldBy = new Set<string>();
      for (let node = 0, edge = 0; node < nodes.length; node += nf.length) {
        const end = edge + nodes[node + nf.indexOf("edge_count")] * ef.length;
        for (; edge < end; edge += ef.length) {
          const to = edges[edge + ef.indexOf("to_node")];
          if (!isObject(to) || !/^(Orphan|Leak|Cleans)\w+\$(?!Heap)/.test(nameOf(to))) continue;
          registrations.add(to);
          // V8's own storage for a function's properties isn't a holder.
          if (!nameOf(node).startsWith("system /")) heldBy.add(nameOf(node));
        }
      }
      const found: Record<string, number> = {};
      registrations.forEach((r) => {
        found[nameOf(r)] = (found[nameOf(r)] ?? 0) + 1;
      });
      expect(found, COMBO).toEqual({
        OrphanHelper$setInterval: 3,
        LeakListener$addEventListener: 2,
        LeakAwait$await: 1,
      });
      // (CleansUp used an observer that others share, and that lives on.)
      if (process.env.BUILD) return; // minified: the wrappers have no name left
      // Held by the wrapper the browser holds, not by the detector's bookkeeping.
      expect([...heldBy], COMBO).toEqual(["heapTrackerCallback"]);
    });

    for (const scenario of ["CleansUp", "CleansUpResizeObserver", "OwnElementOnly"]) {
      for (const query of ["", "?strict"]) {
        test(`${scenario}${query}: nothing reported, nothing left in the ledger`, async ({ page }) => {
          const errors = await open(page, query);
          const { leaks, orphans } = await visit(page, scenario, 3);
          // Kept in memory by something else, attribution or not: by Chromium
          // (see the scenario), and the last OwnElementOnly with React 17. It
          // may be reported, then, but must not be blamed on anything.
          const mayBeKept =
            scenario === "CleansUpResizeObserver" ||
            (process.env.REACT === "17" && scenario === "OwnElementOnly");
          if (mayBeKept) expect(leaks.flatMap((l) => l.retainers), COMBO).toEqual([]);
          else expect(leaks, COMBO).toEqual([]);
          expect(orphans, COMBO).toEqual([]);
          const rows = await page.evaluate(() => window.__heapTracker!.registrations());
          expect(text(rows), COMBO).toEqual(["App: setInterval"]);
          expect(errors).toEqual([]);
        });
      }
    }

    // The same script as __tests__/attribution-transparency.test.js, here
    // against the browser's own functions.
    test("the page can't tell the patched functions from the native ones", async ({ page }) => {
      const script = readFileSync(
        new URL("../../__tests__/registration-behavior.js", import.meta.url),
        "utf8",
      ).replace("module.exports =", "window.__behavior =");
      type Behavior = (own: (fn: () => unknown) => unknown, o: object) => Promise<string[]>;
      const run = (owned: boolean) =>
        page.evaluate((asComponent) => {
          const marker = { [Symbol.toStringTag]: "Card$Heap" };
          const owner = window.__heapTracker?.owner;
          if (asComponent) window.__heapTracker!.track(marker, "Card");
          return (window as unknown as { __behavior: Behavior }).__behavior(
            (fn) => (asComponent ? owner!.run(marker, fn) : fn()),
            { inBrowser: true },
          );
        }, owned);

      // index.html without its scripts: a page of the same origin, unpatched.
      await page.route("**/native.html", (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }),
      );
      await page.goto("/native.html");
      await page.addScriptTag({ content: script });
      const native = await run(false);
      expect(native.length).toBeGreaterThan(100);

      await open(page);
      await page.addScriptTag({ content: script });
      expect(await run(false), COMBO).toEqual(native);
      expect(await run(true), COMBO).toEqual(native);
    });

    test("StrictMode: hooks keep their component, counts stay right", async ({ page }) => {
      await open(page, "?strict");
      const { leaks } = await visit(page, "LeakInNestedHook");
      const leak = leaks.find((l) => l.component === "useTick");
      // React 17, and any production build, run them once.
      const once = process.env.REACT === "17" || !!process.env.BUILD;
      expect(text(leak?.retainers), COMBO).toEqual([
        `LeakInNestedHook › useClock › useTick: setInterval ×${once ? 1 : 2}`,
      ]);
    });
  });
}
