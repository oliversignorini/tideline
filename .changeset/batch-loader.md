---
"@tideline/client": patch
"@tideline/react": patch
---

On-demand reads made within `batchMs` (50 ms) go as one fetch; `client.prefetch(kind, key)` starts a load early; `useCollection(kind, key, { suspend: true })` suspends until loaded; an ask made before the tab syncs is no longer lost.
