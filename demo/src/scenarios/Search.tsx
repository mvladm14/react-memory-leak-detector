import { useEffect, useState } from "react";

/** Requests the "server" hasn't answered, as the browser holds a fetch(). */
const pendingRequests = new Set<() => void>();

/** A server that never answers. Like fetch(), it rejects when aborted. */
function request(signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const answer = () => resolve("results");
    pendingRequests.add(answer);
    signal?.addEventListener("abort", () => {
      pendingRequests.delete(answer);
      reject(new DOMException("Aborted", "AbortError"));
    });
  });
}

export function LeakySearch() {
  const [results, setResults] = useState("searching…");
  useEffect(() => {
    async function search() {
      setResults(await request());
    }
    search();
  }, []);
  return <p>{results}</p>;
}

export function FixedSearch() {
  const [results, setResults] = useState("searching…");
  useEffect(() => {
    const controller = new AbortController();
    async function search() {
      try {
        setResults(await request(controller.signal));
      } catch {
        // Aborted: nobody is waiting any more.
      }
    }
    search();
    return () => controller.abort();
  }, []);
  return <p>{results}</p>;
}
