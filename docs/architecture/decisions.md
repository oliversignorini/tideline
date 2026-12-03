# Decisions

From the 2026-11-30 session with Ollie (Linear design video, sync engine research, a survey of his repos). Research and survey: brain wiki `stack-standards`, "Instant feel".

## Settled

- **D1. What it is.** A hand-built sync engine, not PowerSync or another vendor. The browser holds a copy of the data; reads are local; a write applies locally at once, waits in an outbox, and syncs in the background; other clients get it live. (Ollie)
- **D2. Shape.** One wire protocol, one TypeScript browser core, one thin server adapter per stack. Not a shared sync server. Each backend keeps its own auth and permissions. (Ollie)
- **D3. Home.** A tool repo, `tools/tideline`, started from an empty repo: no stack template fits a library. (Ollie)
- **D4. First adapters.** Django (keel) and Next + Drizzle (skiff) both land in the first version, so the protocol is proven stack-neutral from the start. (Ollie)
- **D5. Harvest, don't invent.** Port, with their tests:
  - sireline `apps/api/sireline/sync/` (`Change`, `SyncCounter`, `record_change()` under a counter-row lock, the `since` / `epoch` / `reset` endpoint): the pull half.
  - sireline `apps/api/sireline/commands/` (`CommandReceipt` keyed by the client's command id, `base_version` conflicts): the push half.
  - sireline `apps/mobile/src/lib/queue.ts`, `sync.ts`, `sync-once.ts`: the outbox state machine (queued, sent, accepted, rejected, conflicted, superseded) and the push-then-pull loop.
  - keel `jobs/sse.py`, `pubsub.py` and `use-job-stream.ts`: live stream with a per-scope sequence, gap detection and a polling fallback.
  - Idempotency: keel `core/idempotency.py`; skiff `idempotency_keys` table and transactional claim.
  - sitepay-admin `subscription-registry.ts`: read for its lessons (shared channels, deletes invisible to filtered realtime), port later with the Supabase adapter.
- **D6. Writes are named commands, not row patches.** The client sends `{id, name, args, base_versions}`; the server runs its own service function for that name. The client registers a local applier per command for the instant result. This matches sireline's commands and sitepay-admin's operation registry (ADR-0034).
- **D7. The change log.** Every committed change writes a row `(scope, seq, kind, object_id, version)`; `seq` rises in commit order within a scope. Deletes are tombstone rows. Pull is `since=<seq>` and returns changed rows, tombstones and the new `seq`.
- **D8. Scope.** A sync scope is whatever the host app isolates by (org, project, household, user). The adapter asks the host which scopes the caller may read. Sequences are per scope, as in sireline.
- **D9. Permission changes.** Each scope has an epoch. A change to who may see what bumps it; a client holding an old epoch drops its local copy and bootstraps again. No per-row retroactive removal in v1.
- **D10. Conflicts.** Rows carry a version. A command names the versions it was based on; the server accepts or answers `conflicted`. After every pull the client drops acknowledged commands and re-applies the pending ones on top of server state. Last write wins unless the command asks for a version check.
- **D11. Ids.** Created rows get a client-generated UUIDv7, and adapters accept it. Command ids are client-generated and are the idempotency key.
- **D12. Transport.** Plain HTTP: `pull`, `push`, and a server-sent-events stream that carries only "scope X is now at seq N in epoch E". The client then pulls. Polling when the stream is down. In keel the three routes go through the Next proxy (ADR-0002) like the jobs stream.
- **D13. Browser storage.** IndexedDB behind a small storage interface, an in-memory store on top with subscriptions. One tab syncs (Web Locks); the others follow over BroadcastChannel.
- **D14. Local schema changes.** The store records a schema hash. A different hash clears the local copy and bootstraps again; pending outbox commands are kept. No local migrations in v1.
- **D15. One contract, tested once.** A conformance suite drives any adapter over HTTP. An adapter is done when the suite passes against its demo app. A reference in-memory server in TypeScript passes it too and is what the browser core is tested against.
- **D16. Out of the first version.** Partial or lazy sync (a scope bootstraps whole), merging concurrent text edits, undo/redo. Laravel, Supabase, Vue bindings and the Expo SQLite storage driver wait for milestone 4 (Supabase: D19).
- **D17. Collection definitions.** An app defines each collection's row data once, `{ note: collection<Note>() }`, a type-only definition with no runtime check (the server owns validation). It types `ApplierTx`, so an applier writes what the definition says, and `createTideline({ collections, appliers })` derives the React hooks' types from the same objects the app opens the client with. `openClient` takes the definitions too, and the `Provider` refuses a client opened without a collection the hooks are typed by.
- **D18. Publishing.** The engine ships as public, versioned packages: `@tideline/protocol`, `@tideline/client`, `@tideline/react` and `@tideline/drizzle` on npm, and `tideline-django` on PyPI. Each later adapter publishes to its own ecosystem's registry (Laravel: Packagist). The app-side glue (the route or mount, the hooks file, the provider, the first migration) is scaffolded into the app by `@tideline/cli init` and belongs to the app. Every package shares one version number, and nothing publishes unless the conformance suite passes on the reference server and every adapter. The pilot product is sireline. Until the Publishing milestone lands (`plan.md`), the install guides still copy the sources in with `pnpm vendor`. (Ollie, checkpoint M3)
- **D19. Supabase adapter.** A Supabase app writes through supabase-js with the caller's JWT, and each request is its own transaction, so the adapter can't wrap a command in one. The change log is written by a trigger (`tideline_track`) on each synced table, in the transaction of the write that fires it; deletes are its tombstones, Realtime has no part in it. A command runs the host's API layer (sloop's service functions) with the caller's own client, which carries a `x-tideline-command` header naming the command's claim; the trigger checks the claim, and the base versions stored with it, under the scope's counter lock. Receipts are claimed before the handler runs and settled after; a claim that outlives its runner is settled from its tagged writes. tideline's tables are reached only through `security definer` functions granted to `service_role`. A command is atomic only when it writes in one request; a host that needs more puts that write in one RPC. What such a command guarantees and does not: `docs/protocol.md`, "Commands over several requests". (Claude, #26)

## Open

- Per-row visibility (#48): how a row leaves one caller's device when it stops being visible to them. Replaces D9's whole-scope reset for that case once settled.
- The name `tideline` (Claude's pick).
- Which sireline screen pilots it (D18). Its phone app already runs the same design on SQLite and could converge later.
- Partial sync (#50): the size limit for a whole-scope bootstrap, and how rows enter and leave a window. Replaces D16's whole-scope bootstrap once settled.
- Next + Neon live stream: Postgres LISTEN/NOTIFY against plain polling on serverless hosting.
