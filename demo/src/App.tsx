import { useState, type ComponentType } from "react";
import { scenarios } from "./scenarios";
import { useReport, type Retainer } from "./useReport";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const label = ({ kind, detail, count, owner }: Retainer) =>
  `${kind}${detail ? ` ${detail}` : ""}${count > 1 ? ` ×${count}` : ""} (${owner})`;

/** One version of a scenario, and the buttons to mount and unmount it. */
function Version({ name, Component }: { name: string; Component: ComponentType }) {
  const [mounted, setMounted] = useState(false);
  const [visits, setVisits] = useState(0);

  async function visit(times: number) {
    for (let i = 0; i < times; i++) {
      setMounted(true);
      await wait(50);
      setMounted(false);
      setVisits((n) => n + 1);
      await wait(50);
    }
  }

  return (
    <div className={name.startsWith("Leaky") ? "version leaky" : "version fixed"}>
      <code>{name}</code>
      <div className="buttons">
        <button onClick={() => visit(3)} disabled={mounted}>
          Mount + unmount ×3
        </button>
        <button
          onClick={() => {
            setMounted(!mounted);
            if (mounted) setVisits((n) => n + 1);
          }}
        >
          {mounted ? "Unmount" : "Mount"}
        </button>
      </div>
      <div className="stage">{mounted ? <Component /> : <i>unmounted {visits} times</i>}</div>
    </div>
  );
}

function Report() {
  const { rows, orphans } = useReport();
  return (
    <section className="report">
      <h2>What the detector reports</h2>
      <table>
        <thead>
          <tr>
            <th>Search the snapshot for</th>
            <th>In memory</th>
            <th>Leaked</th>
            <th>Waiting for GC</th>
            <th>Still active</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.component} className={r.stale ? "leaked" : ""}>
              <td>
                <code>{r.component}$Heap</code>
              </td>
              <td>{r.live}</td>
              <td>{r.stale}</td>
              <td>{r.awaitingGc}</td>
              <td>{r.retainers?.map(label).join(", ") || (r.stale ? "nothing it knows of" : "")}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={5}>Nothing in memory. Mount and unmount something on the left.</td>
            </tr>
          )}
        </tbody>
      </table>

      <h2>Still running after unmount</h2>
      {orphans.length === 0 && <p>Nothing so far.</p>}
      <ul>
        {orphans.map((o) => (
          <li key={o.owner}>
            {label(o)}: the component was freed, so <code>{o.owner}$Heap</code> is <b>not</b> in the
            snapshot, but <code>UserSession</code> is
          </li>
        ))}
      </ul>

      <h2>How to check it</h2>
      <ol>
        <li>Mount and unmount a few on the left. Wait 2 seconds.</li>
        <li>
          DevTools → <b>Memory</b> → <b>Collect garbage</b> (the brush icon). If the table still says
          “waiting for GC”, click it again.
        </li>
        <li>The table above now shows what leaked.</li>
        <li>
          <b>Take heap snapshot</b>, and paste a name from the first column into{" "}
          <b>Filter by class</b>. The count (×3) matches “In memory”.
        </li>
        <li>
          Expand it and select an instance. <b>Retainers</b>, below, leads to what the last column
          says. README.md shows an example, and what to expect for each.
        </li>
      </ol>
    </section>
  );
}

export function App() {
  return (
    <>
      <h1>Leak detector demo</h1>
      <main>
        <section>
          {scenarios.map(({ file, title, mistake, Leaky, Fixed }) => (
            <article key={file}>
              <h3>{title}</h3>
              <p>
                {mistake} · <code>src/scenarios/{file}</code>
              </p>
              <div className="versions">
                <Version name={Leaky.name} Component={Leaky} />
                <Version name={Fixed.name} Component={Fixed} />
              </div>
            </article>
          ))}
        </section>
        <Report />
      </main>
    </>
  );
}
