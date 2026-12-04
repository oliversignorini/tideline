---
"@tideline/client": patch
---

`openClient` takes a `storage` driver (IndexedDB stays the default), so an Expo app runs on `openSqliteStorage`; it runs without Web Locks or BroadcastChannel, and both drivers refuse a put of `undefined`.
