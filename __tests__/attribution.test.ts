// The ledger and its reports (src/ledger.ts, src/sweep.ts), with simulated
// garbage collections. attribution.gc.ts does it with real ones.

import type { LeakEvent, Retainer } from "../src/types";

type Mods = {
  store: typeof import("../src/store");
  witness: typeof import("../src/witness");
  config: typeof import("../src/config");
};
type TestWindow = Window & {
  __heapTracker?: any;
  __heapTrackerOptions?: Record<string, unknown>;
};
const w = window as TestWindow & typeof globalThis;

const NATIVE = {
  setTimeout: w.setTimeout,
  setInterval: w.setInterval,
  clearTimeout: w.clearTimeout,
  clearInterval: w.clearInterval,
  requestAnimationFrame: w.requestAnimationFrame,
  cancelAnimationFrame: w.cancelAnimationFrame,
  MutationObserver: w.MutationObserver,
};
const proto = (o: any, ...names: string[]) =>
  names.map((name) => [o, name, o[name]] as const);
const PROTOTYPES = [
  ...proto(EventTarget.prototype, "addEventListener", "removeEventListener"),
  ...proto(Promise.prototype, "then"),
  ...proto(MutationObserver.prototype, "observe", "disconnect"),
];

let mods: Mods;
let leaks: LeakEvent[];
/** "still-running" events, and what they listed. */
let running: LeakEvent[];
let orphans: Retainer[];
const collected = { deref: () => undefined } as unknown as WeakRef<object>;

/** A fresh runtime on unpatched globals. */
function load(entry = "../src/heap-markers-runtime-with-attribution"): void {
  delete w.__heapTracker;
  w.__heapTrackerOptions = {
    logging: false,
    leakAgeMs: 0,
    warnCooldownMs: 0,
    sweepIntervalMs: 1e9,
  };
  jest.isolateModules(() => {
    require(entry);
    mods = {
      store: require("../src/store"),
      witness: require("../src/witness"),
      config: require("../src/config"),
    };
  });
  for (let i = 0; i < 3; i++) mods.witness.noteGc();
  leaks = [];
  running = [];
  orphans = [];
  w.__heapTracker.subscribe((e: LeakEvent) => {
    if (e.type === "leak") leaks.push(e);
    else {
      running.push(e);
      orphans.push(...e.stillRunning!);
    }
  });
}

beforeEach(() => {
  // warnCooldownMs 0 needs time to pass between two sweeps.
  let now = 1_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => (now += 1));
  load();
});

afterEach(() => {
  jest.restoreAllMocks();
  Object.assign(w, NATIVE);
  PROTOTYPES.forEach(([o, name, native]) => {
    o[name] = native;
  });
});

const tracker = () => w.__heapTracker;
const own = <T,>(marker: object, fn: () => T): T => tracker().owner.run(marker, fn);

function mount(name: string, caller?: object): object {
  const marker = { [Symbol.toStringTag]: `${name}$Heap` };
  const previous = caller && tracker().owner.enterHook(caller);
  tracker().track(marker, name);
  if (caller) tracker().owner.exitHook(previous);
  tracker().markMounted(marker);
  return marker;
}

const entries = new Map<object, any>();
/** Unmount; the next sweep gives it a witness, as the real one does. */
function unmount(marker: object): void {
  entries.set(marker, mods.store.instanceToEntry.get(marker));
  tracker().markUnmounted(marker);
}

/** A major collection that frees `freed`, and nothing else. */
function collect(...freed: object[]): void {
  tracker().sweep();
  [...entries.values()].forEach((entry) => {
    if (entry.witness) entry.witness.ref = collected;
  });
  freed.forEach((marker) => {
    entries.get(marker).ref = collected;
  });
  mods.witness.noteGc();
  leaks.length = 0;
  running.length = 0;
  orphans.length = 0;
  tracker().sweep();
}

const noop = () => {};

describe("what a leak event blames", () => {
  it("lists what the stale instance registered and never undid", () => {
    const card = mount("Card");
    own(card, () => {
      setInterval(noop, 1e6);
      setInterval(noop, 1e6);
      clearInterval(setInterval(noop, 1e6));
      document.addEventListener("resize", () => {});
      const removed = () => {};
      document.addEventListener("scroll", removed);
      document.removeEventListener("scroll", removed);
    });
    unmount(card);
    collect();
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toMatchObject({
      component: "Card",
      stale: 1,
      retainers: [
        { owner: "Card", kind: "setInterval", count: 2 },
        { owner: "Card", kind: "addEventListener", detail: '"resize" on document', count: 1 },
      ],
    });
    expect(orphans).toEqual([]);
  });

  it("keeps several apart by owner, kind and target, and counts over all instances", () => {
    const leakOne = () => {
      const card = mount("Card");
      const hook = mount("useHotkey", card);
      own(card, () => {
        setInterval(noop, 1e6);
        setInterval(noop, 1e6);
        document.addEventListener("scroll", () => {});
        document.addEventListener("keydown", () => {});
      });
      own(hook, () => document.addEventListener("keydown", () => {}));
      [hook, card].forEach(unmount);
    };
    leakOne();
    leakOne();
    collect();
    const listener = { kind: "addEventListener", count: 2 };
    const hotkey = { ...listener, owner: "Card › useHotkey", detail: '"keydown" on document' };
    // One event per component or hook. The most frequent first.
    expect(leaks.map((l) => [l.component, l.stale, l.retainers])).toEqual([
      [
        "Card",
        2,
        [
          { owner: "Card", kind: "setInterval", count: 4 },
          { ...listener, owner: "Card", detail: '"scroll" on document' },
          { ...listener, owner: "Card", detail: '"keydown" on document' },
          hotkey,
        ],
      ],
      ["useHotkey", 2, [hotkey]],
    ]);
  });

  it("blames only the instances that leaked, not mounted ones of the same name", () => {
    const gone = mount("Card");
    const mounted = mount("Card");
    own(gone, () => setInterval(noop, 1e6));
    own(mounted, () => setInterval(noop, 1e6));
    unmount(gone);
    collect();
    expect(leaks[0].retainers).toEqual([{ owner: "Card", kind: "setInterval", count: 1 }]);
  });

  it("blames the hooks a component calls, by path", () => {
    const card = mount("Card");
    const outer = mount("useOuter", card);
    const inner = mount("useInner", outer);
    own(inner, () => setInterval(noop, 1e6));
    [inner, outer, card].forEach(unmount);
    collect();
    const expected = [{ owner: "Card › useOuter › useInner", kind: "setInterval", count: 1 }];
    expect(leaks.map((l) => l.component).sort()).toEqual(["Card", "useInner", "useOuter"]);
    leaks.forEach((l) => expect(l.retainers).toEqual(expected));
  });

  it("is empty when something else holds the component", () => {
    const card = mount("Card");
    own(card, () => {
      const id = setTimeout(noop, 1e6);
      clearTimeout(id);
    });
    unmount(card);
    collect();
    expect(leaks[0].retainers).toEqual([]);
  });

  it("names it in the console warning and in report()", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(noop);
    const table = jest.spyOn(console, "table").mockImplementation(noop);
    const card = mount("Card");
    own(card, () => setInterval(noop, 1e6));
    own(card, () => setInterval(noop, 1e6));
    unmount(card);
    tracker().configure({ logging: true });
    collect();
    expect(warn.mock.calls.flat().join("\n")).toMatch(
      /Suspected leak: Card — .* Still active: setInterval ×2 \(Card\)/,
    );
    const rows = tracker().report();
    expect(rows[0].retainers).toEqual([{ owner: "Card", kind: "setInterval", count: 2 }]);
    expect(table.mock.calls[0][0][0].retainers).toBe("setInterval ×2 (Card)");
  });
});

describe("still running after unmount", () => {
  it("reaches subscribe(), as an event of its own type", () => {
    const card = mount("Card");
    const hook = mount("usePolling", card);
    own(hook, () => setInterval(noop, 1e6));
    [hook, card].forEach(unmount);
    collect(hook, card);
    expect(leaks).toEqual([]);
    expect(running).toEqual([
      {
        type: "still-running",
        component: "Card",
        stale: 0,
        live: 0,
        leakAgeMs: 0,
        at: expect.any(Number),
        stillRunning: [{ owner: "Card › usePolling", kind: "setInterval", count: 1 }],
      },
    ]);
  });

  it("is one event per component, and counts its instances still in memory", () => {
    const gone = mount("Card");
    mount("Card"); // stays mounted
    own(gone, () => {
      setInterval(noop, 1e6);
      document.addEventListener("keydown", noop);
    });
    unmount(gone);
    collect(gone);
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ component: "Card", live: 1, stale: 0 });
    expect(running[0].stillRunning!.map((r) => r.kind).sort()).toEqual([
      "addEventListener",
      "setInterval",
    ]);
  });

  // E.g. window.__heapTracker.subscribe(console.log) in the DevTools console,
  // once the console warning is there.
  it("is told to a listener that subscribes after it was found, once", () => {
    const card = mount("Card");
    own(card, () => setInterval(noop, 1e6));
    unmount(card);
    collect(card);
    expect(running).toHaveLength(1);

    const late: LeakEvent[] = [];
    const listener = (e: LeakEvent) => late.push(e);
    const unsubscribe = tracker().subscribe(listener);
    tracker().sweep();
    tracker().sweep();
    expect(late.map((e) => [e.type, e.component])).toEqual([["still-running", "Card"]]);
    expect(running).toHaveLength(1); // the first listener isn't told again

    unsubscribe();
    tracker().subscribe(listener); // a new subscription starts over
    tracker().sweep();
    expect(late).toHaveLength(2);
  });

  it("is in report(), although no instance is in memory", () => {
    const table = jest.spyOn(console, "table").mockImplementation(noop);
    const card = mount("Card");
    own(card, () => setInterval(noop, 1e6));
    unmount(card);
    collect(card);
    const [row, ...rest] = tracker().report();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      component: "Card",
      live: 0,
      stale: 0,
      awaitingGc: 0,
      retainers: [],
      stillRunning: [{ owner: "Card", kind: "setInterval", count: 1 }],
    });
    tracker().configure({ logging: true });
    tracker().report();
    expect(table.mock.calls[0][0][0].stillRunning).toBe("setInterval (Card)");
  });

  it("warns once in the console, naming the component and what runs", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(noop);
    tracker().configure({ logging: true });
    const card = mount("Card");
    own(card, () => setInterval(noop, 1e6));
    unmount(card);
    collect(card);
    tracker().sweep();
    expect(warn.mock.calls.flat()).toEqual([
      expect.stringMatching(/Still running after unmount: Card — setInterval \(Card\)\./),
    ]);
  });

  it("is reported once, and again only when there are more", () => {
    const leakOne = () => {
      const card = mount("Card");
      own(card, () => setInterval(noop, 1e6));
      unmount(card);
      collect(card);
    };
    leakOne();
    expect(orphans.map((o) => o.count)).toEqual([1]);
    orphans.length = 0;
    tracker().sweep();
    tracker().sweep();
    expect(orphans).toEqual([]);
    leakOne();
    expect(orphans.map((o) => o.count)).toEqual([2]);
  });

  it("waits for leakAgeMs, and respects suspectThreshold", () => {
    tracker().configure({ leakAgeMs: 1e6, suspectThreshold: 2 });
    const cards = [mount("Card"), mount("Card")];
    cards.forEach((card) => own(card, () => setInterval(noop, 1e6)));
    unmount(cards[0]);
    unmount(cards[1]);
    collect(...cards);
    expect(orphans).toEqual([]);
    tracker().configure({ leakAgeMs: 0, suspectThreshold: 3 });
    tracker().sweep();
    expect(orphans).toEqual([]);
    tracker().configure({ suspectThreshold: 2 });
    tracker().sweep();
    expect(orphans.map((o) => o.count)).toEqual([2]);
  });

  it("is silent while the component, or one above it, is still in memory", () => {
    const card = mount("Card");
    const hook = mount("usePolling", card);
    own(hook, () => setInterval(noop, 1e6));
    [hook, card].forEach(unmount);
    collect(hook);
    expect(orphans).toEqual([]);
    expect(leaks.map((l) => l.component)).toEqual(["Card"]);
  });

  it("ignores pending promises and listeners on elements outside the document", () => {
    const card = mount("Card");
    const element = document.createElement("div");
    own(card, () => {
      new Promise(noop).then(noop);
      element.addEventListener("click", noop);
      new MutationObserver(noop).observe(element, { childList: true });
    });
    unmount(card);
    collect(card);
    expect(orphans).toEqual([]);
    // The same listener on an element in the document does run.
    document.body.append(element);
    tracker().sweep();
    expect(orphans.map((o) => `${o.kind} ${o.detail}`).sort()).toEqual([
      "MutationObserver on <div>",
      'addEventListener "click" on <div>',
    ]);
    element.remove();
  });

  it("a listener that throws doesn't stop the others", () => {
    const error = jest.spyOn(console, "error").mockImplementation(noop);
    tracker().configure({ logging: true });
    jest.spyOn(console, "warn").mockImplementation(noop);
    const seen: unknown[] = [];
    tracker().subscribe(() => {
      throw new Error("expected");
    });
    const unsubscribe = tracker().subscribe((e: unknown) => seen.push(e));
    const card = mount("Card");
    own(card, () => setInterval(noop, 1e6));
    unmount(card);
    collect(card);
    expect(seen).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

describe("ownership", () => {
  it("follows callbacks into code that knows no component", async () => {
    const card = mount("Card");
    const bus = new EventTarget();
    const library = () =>
      bus.addEventListener("open", () => {
        setTimeout(() => {
          Promise.resolve().then(() => setInterval(noop, 1e6));
        }, 0);
      });
    own(card, library);
    bus.dispatchEvent(new Event("open"));
    await new Promise((resolve) => NATIVE.setTimeout.call(window, resolve, 20));
    expect(tracker().registrations().map((r: any) => `${r.owner} ${r.kind}`)).toEqual([
      "Card addEventListener",
      "Card setInterval",
    ]);
  });

  it("ends with the call, also when it throws", () => {
    const card = mount("Card");
    expect(() =>
      own(card, () => {
        throw new Error("expected");
      }),
    ).toThrow("expected");
    setInterval(noop, 1e6);
    expect(tracker().registrations()).toEqual([]);
  });

  it("an instance that rendered before the runtime loaded is adopted at unmount as before", () => {
    const early = { [Symbol.toStringTag]: "Early$Heap" };
    own(early, () => setInterval(noop, 1e6)); // e.g. a click, after the runtime loaded
    tracker().markUnmounted(early); // first sighting
    entries.set(early, mods.store.instanceToEntry.get(early));
    collect();
    expect(leaks.map((l) => [l.component, l.retainers])).toEqual([
      ["Early", [{ owner: "Early", kind: "setInterval", count: 1 }]],
    ]);
  });
});

describe("registrations()", () => {
  it("lists the ledger with each owner's state", () => {
    const card = mount("Card");
    own(card, () => setInterval(noop, 1e6));
    const state = () => tracker().registrations().map((r: any) => r.ownerState);
    expect(tracker().registrations()).toEqual([
      { owner: "Card", kind: "setInterval", ageSecs: expect.any(Number), ownerState: "mounted" },
    ]);
    unmount(card);
    expect(state()).toEqual(["unmounted"]);
    collect(card);
    expect(state()).toEqual(["freed"]);
  });
});

describe("outside development", () => {
  it("the runtime patches nothing and events look as before", () => {
    Object.assign(w, NATIVE);
    PROTOTYPES.forEach(([o, name, native]) => {
      o[name] = native;
    });
    load("../src/heap-markers-runtime");
    expect(window.setInterval).toBe(NATIVE.setInterval);
    PROTOTYPES.forEach(([o, name, native]) => expect(o[name]).toBe(native));
    expect(tracker().owner).toBeUndefined();
    expect(tracker().registrations()).toEqual([]);

    const card = mount("Card");
    unmount(card);
    collect();
    expect(Object.keys(leaks[0]).sort()).toEqual([
      "at",
      "component",
      "leakAgeMs",
      "live",
      "stale",
      "type",
    ]);
    expect(tracker().report()[0]).not.toHaveProperty("retainers");
  });

  it("a second copy of the runtime doesn't patch again", () => {
    const patched = window.setInterval;
    expect(patched).not.toBe(NATIVE.setInterval);
    jest.isolateModules(() => {
      require("../src/heap-markers-runtime-with-attribution");
    });
    expect(window.setInterval).toBe(patched);
  });
});
