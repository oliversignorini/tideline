---
"@tideline/client": patch
---

`openClient` takes a `storage` driver (IndexedDB stays the default), so an Expo app runs on `openSqliteStorage`; that driver leads alone without Web Locks or BroadcastChannel, a browser page without Web Locks (not a secure context) refuses to open rather than run two syncing tabs, and both drivers refuse a put of `undefined`.
