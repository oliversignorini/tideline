---
"@tideline/protocol": minor
"@tideline/client": minor
---

Partial sync (#50): each kind loads eager, windowed or on demand; pull takes `kinds` and `windows`, `POST fetch` reads on-demand rows by key; the client reads a kind from disk on first use, bootstraps in priority groups and records sets held in full.
