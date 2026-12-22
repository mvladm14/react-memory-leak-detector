import react from "@vitejs/plugin-react";
import heapMarkers from "react-memory-leak-detector/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    // 2 s instead of 10: less waiting between unmounting and the verdict.
    heapMarkers({ leakAgeMs: 2000 }),
    react(),
  ],
});
