// Production-build helpers for the production suites (production*.gc.ts).

import path from "path";
import React from "react";

import { loadMinifier, runEsbuild, type MinifierName } from "./minifiers";

/** Install the runtime as a production app ships it: bundled, then minified. */
export async function loadMinifiedRuntime(
  minifier: MinifierName = "terser",
  entry = "runtime.ts",
): Promise<string> {
  const bundle = runEsbuild([
    path.join(__dirname, "../src", entry),
    "--bundle",
    "--format=iife",
    "--target=es2020",
    "--log-level=warning",
  ]);
  const code = await (await loadMinifier(minifier))(bundle);
  // eslint-disable-next-line no-new-func
  new Function(code)();
  return code;
}

/** React's production build, unlike its development build, doesn't freeze elements. */
export const isProductionReact = (): boolean =>
  !Object.isFrozen(React.createElement("div"));

type Root = { render(element: React.ReactElement): void; unmount(): void };

/**
* Mount into a fresh container without @testing-library (production React
* doesn't support its `act`). Renders are synchronous.
*/
export function createTestRoot(): Root {
  const container = document.createElement("div");
  document.body.appendChild(container);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ReactDOM = require("react-dom");
  const major = Number(React.version.split(".")[0]);
  if (major >= 18) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createRoot } = require("react-dom/client");
    const root = createRoot(container);
    return {
      render: (element) => ReactDOM.flushSync(() => root.render(element)),
      unmount: () => {
        root.unmount();
        container.remove();
      },
    };
  }
  return {
    render: (element) => ReactDOM.render(element, container),
    unmount: () => {
      ReactDOM.unmountComponentAtNode(container);
      container.remove();
    },
  };
}

/** Yield a few macrotasks, so React's scheduler runs pending passive effects. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}
