// Browser support. The tracker needs WeakRef and FinalizationRegistry
// (Chrome 84, Firefox 79, Safari 14.1). Where either is missing the runtime
// installs nothing (see runtime.ts), and importing it must not throw, so
// module-level registries are created through `createRegistry`.

export const supported: boolean =
  typeof WeakRef === "function" && typeof FinalizationRegistry === "function";

/** The part of FinalizationRegistry the runtime uses. */
export type Registry<T> = { register(target: object, heldValue: T): void };

export function createRegistry<T>(cleanup: (heldValue: T) => void): Registry<T> {
  return supported
    ? new FinalizationRegistry<T>(cleanup)
    : { register: () => undefined };
}
