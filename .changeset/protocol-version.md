---
"@tideline/protocol": patch
---

Protocol version check on connect: the client sends `tideline-protocol`, a server that doesn't speak it answers `426 protocol_mismatch`, and the sync status shows `protocolMismatch`.
