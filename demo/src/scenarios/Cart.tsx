import { useEffect, useState } from "react";

/** A store of the app's own. The detector can't know it exists. */
const cartListeners = new Set<() => void>();
const cart = {
  subscribe(listener: () => void): () => void {
    cartListeners.add(listener);
    return () => cartListeners.delete(listener);
  },
};

export function LeakyCart() {
  const [items, setItems] = useState(0);
  useEffect(() => {
    cart.subscribe(() => setItems((n) => n + 1));
  }, []);
  return <p>{items} items</p>;
}

export function FixedCart() {
  const [items, setItems] = useState(0);
  useEffect(() => cart.subscribe(() => setItems((n) => n + 1)), []);
  return <p>{items} items</p>;
}
