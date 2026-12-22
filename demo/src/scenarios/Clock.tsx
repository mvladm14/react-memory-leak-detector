import { useEffect, useState } from "react";

export function LeakyClock() {
  const [time, setTime] = useState(() => new Date());
  useEffect(() => {
    setInterval(() => setTime(new Date()), 1000);
  }, []);
  return <p>{time.toLocaleTimeString()}</p>;
}

export function FixedClock() {
  const [time, setTime] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setTime(new Date()), 1000);
    return () => clearInterval(id);
  }, []);
  return <p>{time.toLocaleTimeString()}</p>;
}
