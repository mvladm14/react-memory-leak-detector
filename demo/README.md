# Demo

Eight ways to leak in React, each next to its fixed version, to check by hand
that what the detector reports is really in a heap snapshot.

```bash
npm install && npm run build   # in the repo's root: builds the detector
cd demo
npm install
npm start                      # opens http://localhost:5173
```

Needs Node ^20.19 or >=22.12, and Chrome. After changing the detector, run
`npm run update-detector` here: the demo installs a copy of it.

## Check a report

1. Click **Mount + unmount ×3** on a few of them, leaky and fixed. Wait 2 seconds
   (`leakAgeMs` in `vite.config.mjs`).
2. In DevTools, open **Memory** and click **Collect garbage**, the brush icon.
   The table on the page now says what leaked, and so does the console. If it
   still says "waiting for GC", click again: right after the page loads, the
   detector needs to have seen two collections before its first verdict.
3. Click **Take heap snapshot**. Paste a name from the table's first column, such
   as `LeakyClock$Heap`, into **Filter by class**. Each `$Heap` object is one
   instance of the component or hook: the `×3` is the table's "In memory".
4. Expand it and select an instance. **Retainers**, below, shows what holds it:

![LeakyClock$Heap ×3 in a heap snapshot. Its retainers lead from the marker to Clock.tsx:6, heapTrackerCallback, and a DOMTimer](snapshot.png)

Read it downwards. The first lines are always the same: the marker, in the
component's scope (`_heap_`). Then comes the callback that was leaked, with a link
to its source (`Clock.tsx:6`), and what holds that. `heapTrackerCallback` is the
detector's own wrapper around the callback. Everything after it is the browser's:
here a `DOMTimer`, which is the `setInterval` in the report.

## What to expect

After **Mount + unmount ×3**:

| Scenario | The report says | Filter by class | Retainers lead to |
| --- | --- | --- | --- |
| Timer | `setInterval ×3 (LeakyClock)` | `LeakyClock$Heap` ×3 | `Clock.tsx` → `DOMTimer` |
| Event listener | `addEventListener "resize" on window ×3` | `LeakyWindowSize$Heap` ×3 | `WindowSize.tsx` → `V8EventListener` → `Window` |
| Renders nothing | `addEventListener "keydown" on document ×3` | `LeakyShortcuts$Heap` ×3 | `Shortcuts.tsx` → `V8EventListener` → `HTMLDocument` |
| Request never answered | `await ×3 (LeakySearch)` | `LeakySearch$Heap` ×3 | `Generator` (the suspended `search()`) → `PromiseReaction` → `pendingRequests` |
| Hook with a timer | `setInterval ×3 (LeakyPrices › useLeakyPolling)` | `useLeakyPolling$Heap` ×3, and no `LeakyPrices$Heap` | `Prices.tsx` → `DOMTimer` |
| Hook with an observer | `MutationObserver on <html> ×3 (LeakyTheme › useLeakyTheme)` | `useLeakyTheme$Heap` ×3, and no `LeakyTheme$Heap` | `Theme.tsx` → `MutationObserver` → `<html>` |
| Timer that outlives its component | "Still running after unmount": `setInterval ×3 (LeakySession)` | no `LeakySession$Heap`, but `UserSession` ×3 | `Session.tsx` → `DOMTimer` |
| The app's own store | leaked ×3, "nothing it knows of" | `LeakyCart$Heap` ×3 | `Cart.tsx` → `Set` → `cartListeners` |

And for every `Fixed…` name: no `$Heap` object at all.

Two of these are worth a closer look:

- **Hooks.** In the two hook scenarios only the hook is held, since the callback
  uses nothing of the component around it. The component is freed, and the report
  names it only to say who called the hook.
- **The store.** `cart.subscribe()` is the app's own code, which the detector
  can't follow. It says that the component leaked, but not why: that is what the
  snapshot is for.

While something is mounted, its `$Heap` objects are in the snapshot as well, held
by React. Unmount first.

If a `Fixed…` component does show up, try an Incognito window: extensions, such as
React DevTools, can hold on to components themselves.
