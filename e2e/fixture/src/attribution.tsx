// The first line, as the README says: what the first screen registers is in
// the ledger only if the runtime loads before the app.
import "react-memory-leak-detector/runtime";
import { StrictMode, useEffect, useState, type ComponentType } from "react";
import { mountSync } from "./mount";
import * as scenarios from "./attribution/scenarios";
import { fixed, runs } from "./attribution/outside";

// The attribution entry (/attribution.html), driven by
// playwright/attribution.spec.ts through `window.__attribution`.

type Name = keyof typeof scenarios;
type Retainer = { owner: string; kind: string; detail?: string; count: number };
type Leak = { component: string; stale: number; retainers?: Retainer[] };

const leaks: Leak[] = [];
/** What "still-running" events listed, one entry each. */
const orphans: Retainer[] = [];
const tracker = window.__heapTracker;
tracker?.subscribe((event) => {
  if (event.type === "leak") leaks.push(event);
  else orphans.push(...event.stillRunning!);
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let show: (name: Name | null) => void;

function App() {
  const [name, setName] = useState<Name | null>(null);
  useEffect(() => {
    show = setName;
    // On the first screen, mounted for good.
    const id = setInterval(() => {}, 60_000);
    return () => clearInterval(id);
  }, []);
  const Scenario = name && (scenarios[name] as ComponentType);
  return <main>{Scenario && <Scenario />}</main>;
}

const strict = new URLSearchParams(location.search).has("strict");

export const attribution = {
  leaks,
  orphans,
  runs,
  fixed,
  names: Object.keys(scenarios) as Name[],
  async mount(name: Name | null) {
    show(name);
    await wait(60);
  },
  async visit(name: Name, times = 1) {
    for (let i = 0; i < times; i++) {
      await this.mount(name);
      await this.mount(null);
    }
  },
  /** Collect until every verdict is in: enough rounds for any witness. */
  async settle(rounds = 12) {
    for (let i = 0; i < rounds; i++) {
      tracker?.forceGc();
      await wait(15);
    }
  },
};
declare global {
  interface Window {
    __attribution?: typeof attribution;
  }
}

mountSync(strict ? <StrictMode><App /></StrictMode> : <App />);
window.__attribution = attribution;
