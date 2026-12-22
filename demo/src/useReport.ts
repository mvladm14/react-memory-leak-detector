import { useEffect, useState } from "react";

export type Retainer = { owner: string; kind: string; detail?: string; count: number };
export type Row = {
  component: string;
  live: number;
  stale: number;
  awaitingGc: number;
  retainers?: Retainer[];
};

const tracker = () => window.__heapTracker;

/** report() prints a table each time; a page that polls it shouldn't. */
function quietReport(): Row[] {
  const t = tracker();
  if (!t) return [];
  const { logging } = t.getOptions();
  t.configure({ logging: false });
  const rows = t.report();
  t.configure({ logging });
  return rows;
}

/** What the detector knows now: strings and numbers, never a component. */
export function useReport() {
  const [rows, setRows] = useState<Row[]>([]);
  const [orphans, setOrphans] = useState<Retainer[]>([]);

  useEffect(() => {
    const update = () => setRows(quietReport());
    const id = setInterval(update, 1000);
    const unsubscribe = tracker()?.subscribeOrphans((orphan) =>
      // Reported again as the count grows: keep the latest.
      setOrphans((all) => [...all.filter((o) => o.owner !== orphan.owner), orphan]),
    );
    return () => {
      clearInterval(id);
      unsubscribe?.();
    };
  }, []);

  return { rows: rows.filter((r) => /^(use)?(Leaky|Fixed)/.test(r.component)), orphans };
}
