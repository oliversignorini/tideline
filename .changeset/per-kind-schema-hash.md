---
"@tideline/client": patch
---

Per-kind schema hash (#53): `schemaHash` may be one hash per kind; a changed kind is cleared and pulled again alone while the others stay readable, and a store on the single v1 hash clears once.
