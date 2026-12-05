---
"@tideline/protocol": patch
---

The reference server takes a row's first-logged seq from its own entry, so a row re-created after a delete and hidden again names nothing to a reader past the delete; a prune drops tombstone rows. New conformance check: re-created row (in `COMPACTION_CHECKS`).
