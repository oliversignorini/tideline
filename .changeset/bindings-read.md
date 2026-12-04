---
"@tideline/react": patch
"@tideline/vue": patch
"@tideline/client": patch
"@tideline/protocol": patch
---

`useCollection(kind, key?)` returns `{ loaded, rows }`, not loaded until the kind is on hand (no flash of empty); a windowed pull tombstones every out-of-window row it names after a bootstrap; a reset keeps pending on-demand rows and their follow; `run()` waits for a kind still loading from disk before treating an applier's throw as a miss.
