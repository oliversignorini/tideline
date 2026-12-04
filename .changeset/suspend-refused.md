---
"@tideline/react": patch
"@tideline/client": patch
---

`useCollection(..., { suspend: true })` on a key the server refuses throws the refusal to the error boundary instead of re-suspending for good.
