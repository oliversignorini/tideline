# Plan

Read `decisions.md` first. Each issue is one session and one PR into `beta`.

## M1. Protocol and proof

1. **#4 Scaffold the repo.** No template fits (decision D3): a pnpm workspace in TypeScript (`packages/protocol`, `packages/client`, `packages/react`, `adapters/drizzle`, `demo`) and a Python package at `adapters/django` managed by uv. Vitest, pytest, one `pnpm check`, CI through the standard workflow. Done when: `pnpm check`, `pnpm test` and `uv run pytest` pass on an empty test in each package. Blocked by: —
2. **#5 Write the protocol.** `docs/protocol.md` on one page plus TypeScript types and JSON Schemas in `packages/protocol`: `pull`, `push`, `stream`, command and change shapes, the outbox states, errors, epoch and reset rules (D6 to D12). Take the shapes from sireline's sync and commands apps. Done when: every example in the doc validates against the schemas in a test. Blocked by: 1
3. **#6 Reference server.** An in-memory TypeScript server implementing the protocol, with scopes, versions, tombstones, epochs and idempotent commands, startable on a port. Done when: its unit tests cover each rule in `protocol.md`. Blocked by: 2
4. **#7 Conformance suite.** A black-box runner, `pnpm conformance <base-url>`, that needs only a demo "notes" resource and two users: ordering, `since`, tombstones, replayed command ids, version conflicts, epoch reset, scope isolation, stream poke. Done when: it passes against the reference server and fails when one rule is deliberately broken. Blocked by: 3

- **Checkpoint M1 (#8).** Ollie reads `docs/protocol.md` and sees the conformance run pass.

## M2. Browser core

5. **#9 Local store.** Storage interface, IndexedDB driver, in-memory collections with subscriptions, schema-hash reset (D13, D14). Done when: tests on fake-indexeddb show data surviving a reload and a hash change clearing it but keeping the outbox. Blocked by: Checkpoint M1
6. **#10 Outbox.** Port sireline's `queue.ts` state machine and its tests; persist it through the storage interface. Done when: the ported tests pass and a queued command survives a reload. Blocked by: 5
7. **#11 Commands and local appliers.** Register a command with its local applier; apply at once; roll back on rejection; re-apply pending commands after a pull (D6, D10). Done when: tests show the instant result, the rollback, and the rebase. Blocked by: 5, 6
8. **#12 Sync loop.** Bootstrap, pull, push, epoch reset, backoff, online and offline detection, against the reference server. Done when: an integration test goes offline, queues three commands, reconnects and ends equal to the server. Blocked by: 6, 7
9. **#13 Live stream.** Server-sent events client with gap detection and polling fallback, ported from keel's `use-job-stream.ts`. Done when: a change made by client A reaches client B in a test without B polling. Blocked by: 8
10. **#14 Many tabs.** One syncing tab through Web Locks, the rest following over BroadcastChannel, with takeover when the leader closes. Done when: a browser test with two tabs shows one network connection and both tabs updating. Blocked by: 8
11. **#15 React bindings.** Provider, a read hook on `useSyncExternalStore`, a command hook, a sync-status hook (online, pending count, last error). Done when: component tests pass and the hooks are typed from the command and collection definitions. Blocked by: 7, 8
12. **#16 Demo app.** A small notes app in `demo/` using the bindings, pointed at any base URL. Done when: two browser windows on the reference server show each other's edits, and edits made offline arrive after reconnecting. Blocked by: 9, 10, 11

- **Checkpoint M2 (#17).** Ollie uses the demo in two windows, pulls the network, edits, and reconnects.

## M3. Two real backends

13. **#18 Django adapter: change log and pull.** Port sireline's `sync` app as a reusable Django app: models, `record_change()`, the Ninja pull route, and hooks for scope and permission. Done when: the pull half of the conformance suite passes against a Django demo project. Blocked by: Checkpoint M2
14. **#19 Django adapter: commands and push.** Port sireline's `commands` app: receipts, version checks, a command registry the host app fills. Done when: the whole conformance suite except stream passes. Blocked by: 13
15. **#20 Django adapter: stream.** Port keel's SSE and Redis pub/sub service, and write the Next proxy passthrough recipe (ADR-0002). Done when: the full conformance suite passes against the Django demo. Blocked by: 14
16. **#21 Drizzle adapter: change log and pull.** Schema for changes, counters and receipts, `recordChange` inside the caller's transaction, a route-handler factory for Next, hooks for scope and permission. Done when: the pull half of the conformance suite passes against a Next demo project on Postgres. Blocked by: Checkpoint M2
17. **#22 Drizzle adapter: commands, push and stream.** Command registry, receipts using skiff's transactional idempotency claim, and the stream route. Done when: the full conformance suite passes against the Next demo. Blocked by: 16
18. **#23 One demo, both backends, in CI.** Run the M2 demo and a browser test (two windows, offline edits) against the Django and the Next demo projects on every PR. Done when: CI shows both runs green. Blocked by: 12, 15, 17
19. **#24 Install guides.** "Add tideline to a keel app" and "Add tideline to a skiff app": steps, the hooks to fill, the one screen to convert first. Done when: a fresh agent session follows each guide on a scratch copy of the template and the demo resource syncs. Blocked by: 18

- **Checkpoint M3 (#25).** Ollie runs the same demo against Django and against Next, and decides the pilot product and how apps install tideline.

## Publishing

Decision D18: tideline installs from public packages, not copied-in source. The engine is versioned packages; the app-side glue is scaffolded files the app owns.

20. **#76 Record the decision and the package conventions.** D18 in `decisions.md`, this milestone, and the package rule in `AGENTS.md`. Done when: the three docs agree. Blocked by: Checkpoint M3
21. **#77 Build each package to `dist`.** ESM plus types, publishable manifests, `pnpm pack:check` in CI; the wheel checked too. Done when: `pnpm pack:check` passes locally and in CI. Blocked by: 20
22. **#78 One version for every package.** Changesets as one fixed group, `tideline-django` kept on the same number, one changelog. Done when: `pnpm changeset version` moves all six packages (`@tideline/vue` included) together and a hand-edited mismatch fails CI. Blocked by: 21
23. **#79 Protocol version check on connect.** A protocol version in `docs/protocol.md` and the conformance suite, then the reference server, client and both adapters; a mismatch stops syncing and shows in the sync status. Done when: the suite passes on all three backends with the new checks. Blocked by: 20
24. **#80 Claim the package names and set up trusted publishing.** Ollie's: npm org, PyPI pending publisher, the `release` environment. Done when: the issue names the scope to use. Blocked by: —
25. **#81 Release workflow.** On a version tag: the conformance gate on the reference server and every adapter, then publish to npm and PyPI by trusted publishing; a dry-run mode; `docs/releasing.md`. Done when: a dry run is green, and after #80 `0.1.0` of all six packages is published. Blocked by: 21, 22, 23, 24
26. **#82 `@tideline/cli init`.** Scaffolds the app-side glue for Django and Drizzle; never overwrites. Done when: on scratch copies of keel and skiff, `init` plus the three hooks makes the demo resource sync. Blocked by: 21
27. **#83 Install guides on the published packages.** Install, `init`, fill the hooks; an Upgrading page; the copy-in script deleted. Done when: each guide's scripted run passes against the published `0.1.0`. Blocked by: 25, 26

- **Checkpoint Publishing (#84).** Ollie installs tideline into fresh keel and skiff copies from the public registries, sees the demo sync, and says go on the sireline pilot.

## M4. The other stacks

M4's packages (#26 to #29) follow the Publishing conventions from the start: each builds to `dist`, joins the shared version, and is covered by the release gate (D18).

28. **#26 Supabase adapter.** Commands go through the app's API layer, never direct table writes; tombstones come from the change log, not Realtime. Done when: the conformance suite passes against a Supabase demo. Blocked by: Checkpoint M3
29. **#27 Laravel adapter.** Migrations, a `recordChange` helper, routes, policy hooks. Done when: the conformance suite passes against a Laravel demo. Blocked by: Checkpoint M3
30. **#28 Vue bindings.** The same four pieces as the React bindings, as composables. Done when: the demo's Vue twin passes the same browser test. Blocked by: Checkpoint M3
31. **#29 SQLite storage driver for Expo.** A second driver behind the storage interface, so sireline's phone app can move onto tideline. Done when: the local store and outbox tests pass on the SQLite driver. Blocked by: Checkpoint M3
32. **#48 Per-row visibility.** Two people in one scope can be allowed different rows: pull filters by a host hook, a row that stops being visible leaves that device without a whole-scope reset, and writes to unseen rows are refused. Protocol, reference server and conformance first; each adapter gets a follow-up. Needed in all projects (Ollie, 2026-12-01). Done when: the new conformance checks pass against the reference server and each tamper fails exactly its check. Blocked by: Checkpoint M3
33. **#50 Partial sync.** Each kind declares how it loads: eager (with the scope, as today), windowed (only open or recent rows) or on demand (fetched when asked for, then kept current). Pull sends only what the client holds; rows enter and leave a window without a scope reset; the device copy stays bounded. Protocol, reference server, conformance and client first; each adapter gets a follow-up. Designed together with #48. Done when: the new conformance checks pass against the reference server, each tamper fails exactly its check, and client tests show a windowed and an on-demand kind staying current. Blocked by: Checkpoint M3, 32

- **Checkpoint M4 (#30).** Ollie picks which products adopt it next.
