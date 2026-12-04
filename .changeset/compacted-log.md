---
"@tideline/protocol": patch
---

The reference server keeps one change log entry per row, so a bootstrap reads one entry per row rather than the scope's history; `pruneTombstones` drops tombstones and visibility entries and resets clients behind its horizon (D24). Three conformance checks: compacted bootstrap, delete while behind, tombstone horizon (`COMPACTION_CHECKS` for adapters that skip the first and last).
