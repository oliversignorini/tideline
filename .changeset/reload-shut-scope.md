---
"@tideline/client": patch
---

A scope that was shut during a per-kind reload reads its kind "not loaded" while it pulls it again, never loaded with that scope's rows missing.
