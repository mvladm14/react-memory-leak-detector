import { useEffect, useRef } from "react";

// Components that render nothing: they exist for their effect.

export function LeakyShortcuts() {
  const pressed = useRef<string[]>([]);
  useEffect(() => {
    document.addEventListener("keydown", (e) => pressed.current.push(e.key));
  }, []);
  return null;
}

export function FixedShortcuts() {
  const pressed = useRef<string[]>([]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => pressed.current.push(e.key);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  return null;
}
