import "react-memory-leak-detector/runtime"; // first, before anything registers
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// No <StrictMode>: it runs every effect twice, so each visit would leak two
// timers and the numbers would be harder to compare.
createRoot(document.getElementById("root")!).render(<App />);
