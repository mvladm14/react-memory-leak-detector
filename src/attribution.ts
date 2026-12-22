// Attribution: who registered the timer, listener, promise or observer that is
// still there. Development only, and separate from the core runtime; see
// extension.ts.
//
//   owner.ts    whose code is running
//   patches.ts  the patched registration functions
//   ledger.ts   what they registered, and what of it is still active
//
// Importing this registers the extension. The tracker installs it, and the
// patches, only if it installs itself.

import { extension } from "./extension.js";
import { orphans, registrations, retainersOf } from "./ledger.js";
import { enter, enterHook, exitHook, leave, parentFor, resume, run } from "./owner.js";
import { installPatches, recordAwait } from "./patches.js";

extension.current = {
  install(api) {
    installPatches();
    api.owner = {
      run,
      enter,
      pause(frame, value) {
        recordAwait(frame.owner, value);
        leave(frame);
      },
      resume,
      leave,
      enterHook,
      exitHook,
    };
  },
  parentFor,
  retainersOf,
  orphans,
  registrations,
};
