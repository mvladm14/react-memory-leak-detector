// Where attribution (attribution.ts, development only) plugs into the core
// runtime.
//
// The core never imports attribution: it calls whatever is registered here.
// So the production runtime ships without the patches, the owner tracking and
// the ledger, and behaves exactly as it did before they existed.

import type {
  LiveEntry,
  RegistrationRow,
  Retainer,
  TrackerApi,
} from "./types.js";

export type Extension = {
  /** Runs once, when the tracker installs itself, before anything else can. */
  install(api: TrackerApi): void;
  /** The component or hook whose render is calling the one being tracked. */
  parentFor(componentName: string): LiveEntry | null;
  /** Registrations still active that were made by any of `entries`. */
  retainersOf(entries: LiveEntry[]): Retainer[];
  /** Registrations still active although their component was freed, by component. */
  orphans(now: number): Map<string, Retainer[]>;
  registrations(): RegistrationRow[];
};

export const extension: { current: Extension | null } = { current: null };
