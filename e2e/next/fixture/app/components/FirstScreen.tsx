"use client";
import { useEffect } from "react";

/** On the page from the start: registers as soon as the page hydrates. */
export function FirstScreen() {
  useEffect(() => {
    const id = setInterval(() => {}, 60_000);
    return () => clearInterval(id);
  }, []);
  return <p data-testid="first-screen">first screen</p>;
}
