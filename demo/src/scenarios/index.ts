import type { ComponentType } from "react";
import { FixedCart, LeakyCart } from "./Cart";
import { FixedClock, LeakyClock } from "./Clock";
import { FixedPrices, LeakyPrices } from "./Prices";
import { FixedSearch, LeakySearch } from "./Search";
import { FixedSession, LeakySession } from "./Session";
import { FixedShortcuts, LeakyShortcuts } from "./Shortcuts";
import { FixedTheme, LeakyTheme } from "./Theme";
import { FixedWindowSize, LeakyWindowSize } from "./WindowSize";

export type Scenario = {
  file: string;
  title: string;
  mistake: string;
  Leaky: ComponentType;
  Fixed: ComponentType;
};

export const scenarios: Scenario[] = [
  {
    file: "Clock.tsx",
    title: "Timer",
    mistake: "setInterval is never cleared",
    Leaky: LeakyClock,
    Fixed: FixedClock,
  },
  {
    file: "WindowSize.tsx",
    title: "Event listener",
    mistake: "the resize listener is never removed",
    Leaky: LeakyWindowSize,
    Fixed: FixedWindowSize,
  },
  {
    file: "Shortcuts.tsx",
    title: "Component that renders nothing",
    mistake: "returns null, and never removes its keydown listener",
    Leaky: LeakyShortcuts,
    Fixed: FixedShortcuts,
  },
  {
    file: "Search.tsx",
    title: "Request that is never answered",
    mistake: "an await that never finishes, and is never aborted",
    Leaky: LeakySearch,
    Fixed: FixedSearch,
  },
  {
    file: "Prices.tsx",
    title: "Hook with a timer",
    mistake: "the leak is in the hook, not in the component using it",
    Leaky: LeakyPrices,
    Fixed: FixedPrices,
  },
  {
    file: "Theme.tsx",
    title: "Hook with an observer",
    mistake: "the MutationObserver is never disconnected",
    Leaky: LeakyTheme,
    Fixed: FixedTheme,
  },
  {
    file: "Session.tsx",
    title: "Timer that outlives its component",
    mistake: "the component is freed, but the timer keeps running",
    Leaky: LeakySession,
    Fixed: FixedSession,
  },
  {
    file: "Cart.tsx",
    title: "Subscription to the app's own store",
    mistake: "never unsubscribed; the detector can't see what holds it",
    Leaky: LeakyCart,
    Fixed: FixedCart,
  },
];
