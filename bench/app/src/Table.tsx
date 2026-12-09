import { useCallback, useEffect, useMemo, useState } from "react";

// APP_EFFECTS (run.mjs): give Row and Cell a trivial effect of their own.
// React skips the passive-effect phase for subtrees without effects, so this
// changes what the detector's effect adds on top.
declare const __APP_EFFECTS__: boolean;
const useAppEffect: (fn: () => void | (() => void)) => void = __APP_EFFECTS__
  ? (fn) => useEffect(fn, [])
  : () => {};

// Ordinary app code, written the way components usually are: state, a
// memoized value, callbacks, custom hooks. Per row, the detector instruments
// 10 units: Row, useRowLabel, 4 × Cell and 4 × useCell.

function useRowLabel(id: number, tick: number): string {
  return useMemo(() => `Row ${id} · rev ${tick}`, [id, tick]);
}

function useCell(row: number, col: number, tick: number) {
  const [hover, setHover] = useState(false);
  const value = (row * 31 + col * 7 + tick) % 997;
  return { text: `${row}:${col} = ${value}`, hover, setHover };
}

function Cell({ row, col, tick }: { row: number; col: number; tick: number }) {
  const { text, hover, setHover } = useCell(row, col, tick);
  useAppEffect(() => {
    document.body.dataset.cells = "1";
  });
  return (
    <td
      className={hover ? "hover" : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {text}
    </td>
  );
}

const COLUMNS = [0, 1, 2, 3];

function Row({ id, tick }: { id: number; tick: number }) {
  const label = useRowLabel(id, tick);
  const [selected, setSelected] = useState(false);
  const onClick = useCallback(() => setSelected((s) => !s), []);
  useAppEffect(() => {
    document.body.dataset.rows = "1";
  });
  return (
    <tr className={selected ? "selected" : undefined} onClick={onClick}>
      <th>{label}</th>
      {COLUMNS.map((col) => (
        <Cell key={col} row={id} col={col} tick={tick} />
      ))}
    </tr>
  );
}

export function Table({ rows, tick }: { rows: number; tick: number }) {
  const ids = useMemo(() => Array.from({ length: rows }, (_, i) => i), [rows]);
  return (
    <table>
      <tbody>
        {ids.map((id) => (
          <Row key={id} id={id} tick={tick} />
        ))}
      </tbody>
    </table>
  );
}

/** Instrumented units per row (see above). */
export const UNITS_PER_ROW = 10;
