import { useEffect, useState } from "react";

// The leak is in the hook; the component only uses it.

const currentPrice = () => Math.round(100 + Math.random() * 10);

function useLeakyPolling(ms: number) {
  const [price, setPrice] = useState(currentPrice);
  useEffect(() => {
    setInterval(() => setPrice(currentPrice()), ms);
  }, [ms]);
  return price;
}

export function LeakyPrices() {
  const price = useLeakyPolling(1000);
  return <p>${price}</p>;
}

function useFixedPolling(ms: number) {
  const [price, setPrice] = useState(currentPrice);
  useEffect(() => {
    const id = setInterval(() => setPrice(currentPrice()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return price;
}

export function FixedPrices() {
  const price = useFixedPolling(1000);
  return <p>${price}</p>;
}
