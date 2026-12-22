import React, { useEffect, useState } from "react";

// A leak two hooks deep, registered only after an `await`: attribution has to
// follow both to say `HookLeakComponent › useOuter › useInner`.

function useInner(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    async function start() {
      await null;
      // ❌ THE LEAK: never cleared.
      setInterval(() => setN((x) => x + 1), 1000);
    }
    start();
  }, []);
  return n;
}

function useOuter(): number {
  return useInner() * 2;
}

export function HookLeakComponent(): React.ReactElement {
  return <p>{useOuter()}</p>;
}
