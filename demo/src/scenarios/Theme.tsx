import { useEffect, useState } from "react";

const readTheme = () => document.documentElement.dataset.theme ?? "light";

function useLeakyTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readTheme()));
    observer.observe(document.documentElement, { attributes: true });
  }, []);
  return theme;
}

export function LeakyTheme() {
  const theme = useLeakyTheme();
  return <p>{theme} theme</p>;
}

function useFixedTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readTheme()));
    observer.observe(document.documentElement, { attributes: true });
    return () => observer.disconnect();
  }, []);
  return theme;
}

export function FixedTheme() {
  const theme = useFixedTheme();
  return <p>{theme} theme</p>;
}
