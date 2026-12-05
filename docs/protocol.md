# The tideline protocol, v1

Four HTTP routes between the browser core and a server adapter: `pull` reads changes, `push` sends commands, `stream` says when to pull, `fetch` reads rows by key. This page is the contract (D6 to D12 in `architecture/decisions.md`). The schemas are `packages/protocol/src/protocol.schema.json`, the TypeScript types `packages/protocol/src/index.ts`; every JSON example below names its schema and is checked against it in a test.

All bodies are JSON (`snake_case` keys). All four routes sit under one base URL the host app chooses, and use the host app's own authentication: the adapter never decides who may see or change a row, it asks the host's scope and permission hooks.

## Terms

- **Scope.** What the host app isolates data by: an org, a project, a household, a user. A string. A client syncs one or more scopes; every route works on one scope at a time.
- **Row.** One synced object: a `kind` (`note`, `task`), an `id` and a `version`. Ids are UUIDs; a row the client creates gets a client-generated UUIDv7, and the adapter accepts it.
- **Version.** An integer per row, starting at 1 and rising by one on every committed command that changes it, deletion included. A command that writes a row several times raises its version once.
- **Change log.** Every committed change writes `(scope, seq, kind, id, version)`. A visibility entry (below) adds the one user it is for. `seq` rises in commit order within a scope (a counter row locked by the writing transaction), so a client at `seq` N has seen every change up to N. The log holds each row once: a change moves the row's entry to its new `seq`, in the same transaction, rather than adding one (D25), so a row edited 500 times costs a bootstrap one entry. A delete moves it to a tombstone. An entry only ever moves forward, so a client at N still misses nothing. A row created and deleted by the same command never existed: no entry, no tombstone.
- **Visibility.** Who may see a row within a scope the caller reads. The host app's row hook decides it per caller and row; two readers of one scope can see different rows.
- **Epoch.** An opaque, non-empty string per scope. It changes when the scope's data is replaced (a restore, a reseed), or when a host changes who may see what and cannot name the rows it touched. A client holding an old epoch starts that scope again. A new epoch may restart `seq`, so `seq` values are only ever compared within one epoch.
- **Load mode.** How a client holds a kind (Partial pull, below): **eager**, every row of it; **windowed**, only the rows in a window; **on demand**, only the rows it fetched by key. The client decides per kind; the server offers the windows.
- **Window.** A named subset of one kind the host app declares (`task.open`: tasks not done), decided per row from the row as it is now.
- **Command.** A named write. The client never sends row patches: it sends `{id, name, args, base_versions}` and the server runs its own service function for `name`. The client runs a local applier for the same name so the result shows at once.

## Versions

The protocol has a version: an integer, starting at 1, separate from the package versions. It changes only when the wire format changes, or a rule on this page changes so that a client already written would break; a rule such a client already handles keeps it. The client sends it on every pull, push, stream and fetch as the header `tideline-protocol: 1`. One constant per language is its only source: `PROTOCOL_VERSION` and `PROTOCOL_HEADER` in `@tideline/protocol` and in `tideline_django`, and `Tideline::PROTOCOL_VERSION` in the Laravel adapter. A host serving the client from another origin must allow `tideline-protocol` in `Access-Control-Allow-Headers`, or every preflight fails.

A server checks it before anything else, sign-in included. A request without the header is read as version 1, so clients from before the header still sync; once a version 2 exists, a server that speaks only 2 refuses them. A version the server doesn't speak gets `426 protocol_mismatch`, with the versions it does speak, and nothing runs:

```json ErrorResponse
{
  "error": {
    "code": "protocol_mismatch",
    "message": "This server speaks tideline protocol 1: update the app.",
    "supported": [1]
  }
}
```

The client then stops syncing, as on a 401, and its sync status carries `protocolMismatch: { supported }` (`useSyncStatus` in the React and Vue bindings), so the app can tell a person to update. It makes no further requests until the app opens a new client. Only a 426 with the `protocol_mismatch` body stops it: a bare 426, as a proxy may send, is retried like a 500.

Every adapter checks it ahead of its own routing, so no route can skip it. The Django adapter wraps each URL's view that its Ninja API gives the host, outside Ninja: Ninja's `auth=` runs before any parameter is read, but an operation's own `auth=` replaces the api's, so the check doesn't ride on it. A route added to the api later is checked too. The host's own Django middleware still runs first: one that refuses a request without a session (a site-wide login requirement) answers before the 426, so exempt the tideline paths from it or the client sees its 401 or redirect instead. The Laravel adapter's routes run it as middleware that its service provider puts ahead of the host's auth middleware.

## Pull

`GET {base}/pull?scope=org_7f3a&since=41&epoch=e1&limit=500&kinds=note,user&windows=task.open`. The query, as parsed:

```json PullQuery
{
  "scope": "org_7f3a",
  "since": 41,
  "epoch": "e1",
  "limit": 500,
  "kinds": ["note", "user"],
  "windows": ["task.open"]
}
```

`since` defaults to 0 (a bootstrap: everything), `limit` to 500. A `limit` over 2000 is read as 2000. Leave out `epoch` on a bootstrap. `kinds` and `windows` are comma-separated lists, both optional: a pull with neither reads the whole scope; a pull with either is partial (below).

The server reads the change log after `since`, at most `limit` entries, and answers with the current state of each row they name that the caller may see (Visibility, below). A row changed several times appears once. A row that no longer exists is in `deleted`.

```json PullResponse
{
  "scope": "org_7f3a",
  "seq": 44,
  "epoch": "e1",
  "has_more": false,
  "reset": false,
  "rows": [
    {
      "kind": "note",
      "id": "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f",
      "version": 3,
      "data": { "title": "Buy rope", "done": false }
    }
  ],
  "deleted": [{ "kind": "note", "id": "0193a5e2-8d2b-7c4f-a011-6b2e3d4c5f60", "version": 2 }]
}
```

- `seq`: the last change log entry in this page when `has_more`; otherwise the scope's position, its latest `seq`, which may be past the last entry (one pruned, below). Send it back as `since`.
- `epoch`: the scope's current epoch. Send it back as `epoch`.
- `has_more`: more entries wait past `seq`. Pull again straight away.
- `reset`: see below.

### Visibility

The host app's row hook answers, per caller and row, whether the caller may see it; the adapter asks it and never decides. A deleted row is asked about as it was last. `limit` counts change log entries, so a page can name fewer rows than `limit`, or none, and still move `seq`.

- **Rows.** A row the page names goes in `rows` only when the caller may see it now.
- **Tombstones.** A deleted row goes in `deleted` only for a caller who could see it as it was last. A row the caller may not see is otherwise left out entirely: no row, no tombstone.
- **Visibility entries.** When a row stops being visible to a caller, the host logs a visibility entry for that row and that one user: in the transaction of the command that hid it, or on its own for a change made outside commands (a grant revoked, a role changed). It sits in the scope's change log at the row's current version and moves `seq` like any entry, but only its user's pulls name the row: as the row when they may see it, and as a tombstone when they may not and the row was logged at or before their `since` (whether or not they could see it then, so a tombstone may name a row they never held; the client drops it). A bootstrap, a reset and a row born after `since` get no tombstone from it; a row re-created after a delete is born again at the re-create. Everyone else's pulls skip it. So a revoked row leaves that user's devices on their next pull, with no reset, and nobody else learns anything. Log one per user whose visibility changed, never one per reader of the scope.
- **Granted rows.** A row that becomes visible through a write reaches the caller with that write. One granted outside a write (a grant added, a role changed) needs a visibility entry for that user, as above.
- **`seq`.** Still the scope's: every caller reads the same change log, so a page ends at the same `seq` for everyone. Callers who see different rows get different rows from the same pages. A receipt's `seq` still means a pull that reaches it carries the command's effects, on the rows the puller may see.
- A host that cannot name the rows a permission change touched bumps the epoch instead, and every client of the scope starts over (below).

### Partial pull

A scope too large to hold whole is held in part, per kind (D23). A pull that names `kinds` or `windows` (either may be empty) asks only for those:

- **`kinds`**: every row of each kind named, as a whole pull would send it.
- **`windows`**: `kind.window` pairs (`task.open`). A row of that kind goes in `rows` only while it is in one of the windows named for its kind. A kind in `kinds` too is sent whole.
- **Every other kind**: nothing. No rows, no tombstones, whatever the page holds. A client that never asked for a kind receives none of it.
- **Unknown names.** A kind the server does not have is answered with nothing. A window the server does not offer is `400 invalid_request`.

The rules of a whole pull hold within what was asked: Visibility first, then the window. `seq`, `limit` and `has_more` do not change: `seq` is the scope's, `limit` counts change log entries, and a page that names nothing the caller asked for still moves `seq`, so a partial client pages through the same log at the same positions as everyone else, and a receipt's `seq` means the same thing. `epoch` and `reset` work as for a whole pull.

- **Entering a window.** A row that comes into a window does so by a write, which logs an entry: the pull that reaches it sends the row in `rows`.
- **Leaving a window.** A row the page names that the caller may see, of a windowed kind, and in none of the caller's windows for it, goes in `deleted` at its current version on every pull that is not a bootstrap (`since` above 0, no reset), even when it was logged only after `since`: a client may hold such a row, brought by another cursor it joined at the lower place (below), so the server can't tell which of them it holds. It still exists; it has only left this client's part, and the client drops it, or drops the tombstone for a row it never held. A bootstrap gets nothing about rows out of its windows. No reset, in either direction.
- **Without a write.** Window membership is read from the row as it is now. A window that a row can leave or enter without a write (a time window, "changed in the last 30 days") needs the host to log an entry for that row at its current version when it crosses, as a visibility entry does for one user, but for everyone; otherwise clients learn of it only at the row's next write.
- **On demand** is not a pull mode. A client holds such a kind by `fetch` (below), and once it holds any of it, names the kind in `kinds` on every pull after: the pull then sends every visible change to that kind, and the client keeps the rows it holds and the rows that fall in a set it fetched, and drops the rest. Changes cost what they cost for an eager kind; only the bootstrap is saved. The kind is never named while the scope bootstraps.

A client that changes what it asks for (a new window, a new kind) bootstraps just that part from `since=0` in pulls of its own, and joins it to its other pulls once it has caught up (Loading, below). A pull from a lower `since` only sends rows again at their current state, and tombstones every row of a windowed kind its page names out of the windows (Leaving a window), so joining two cursors at the lower one loses nothing: a row the higher cursor brought that has since left a window still goes.

### Epoch and reset

The server answers `reset: true` when `since` is above 0 and either the client's `epoch` is missing or not the current one, `since` is past the scope's last `seq` (the data was restored to an earlier point), or `since` is below the scope's tombstone horizon (below). It then reads from 0, as for a bootstrap:

```json PullResponse
{
  "scope": "org_7f3a",
  "seq": 12,
  "epoch": "e2",
  "has_more": true,
  "reset": true,
  "rows": [
    {
      "kind": "note",
      "id": "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f",
      "version": 3,
      "data": { "title": "Buy rope", "done": false }
    }
  ],
  "deleted": []
}
```

On `reset` the client drops its local copy of that scope, keeps this page and the pages after it, and keeps its outbox: `queued` and `sent` commands are re-applied on top. Its `accepted` commands are dropped, whatever their `seq`: their receipts' `seq` belongs to the old history, and the fresh copy already holds whatever of their effects survived the restore or reseed. A permission change on single rows takes visibility entries, not a reset (Visibility, above).

**Tombstone horizon.** A tombstone stays in the log, at the `seq` of its delete, so a client behind by any number of changes gets every delete among them. Tombstones and visibility entries are pruned by a retention job the host runs: adapters keep them 30 days by default (a setting). The scope records the highest `seq` it pruned, its horizon. A client whose `since` is below the horizon may have missed a delete, so it gets `reset: true`; one at or past it missed nothing. Live rows' entries are never pruned, so the bootstrap a reset leads to reads one entry per row. The prune also moves every entry it keeps past the scope's `seq` (D25), so no bootstrap that starts after it pages below the horizon; a pull from a `since` before the prune starts after the moved entries it already holds (those that were at or before its `since`, which the move kept first), so it receives only what changed.

A caller who may no longer read the scope at all gets `403 scope_forbidden` (below). The client drops its local copy of that scope and stops syncing it; its pending commands for that scope become `rejected` with `scope_forbidden`, so a person sees what did not sync.

## Push

`POST {base}/push` with one scope's commands, oldest first: at most 200 commands in at most 1 MiB of body, or `413 batch_too_large`. A command is too large when a push holding it alone (`{"scope": …, "commands": [it]}` as UTF-8 JSON) is over 1 MiB: splitting can't help it, so the client never sends it and rejects it locally with `command_too_large`. A push of one command that still gets `413` rejects that command the same way.

```json PushRequest
{
  "scope": "org_7f3a",
  "commands": [
    {
      "id": "0193a5e3-0a00-7d10-8e22-7c3f4e5d6a71",
      "name": "notes.create",
      "args": { "id": "0193a5e3-0a00-7d10-8e22-7c3f4e5d6a72", "title": "Fix the gate" }
    },
    {
      "id": "0193a5e3-0b00-7d10-8e22-7c3f4e5d6a73",
      "name": "notes.rename",
      "args": { "id": "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f", "title": "Buy more rope" },
      "base_versions": [
        { "kind": "note", "id": "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f", "version": 3 }
      ]
    }
  ]
}
```

- `id`: client-generated (UUIDv7), and the idempotency key.
- `name`: a command the host app registered, dotted lower case.
- `args`: whatever that command takes. The server validates them per command.
- `base_versions`: the rows the command was based on. Absent or empty: last write wins.

The server runs the commands in order, each in its own transaction (or, where the host writes through a per-request API, under the rules in "Commands over several requests" below), and answers each with a receipt, in the same order:

```json PushResponse
{
  "results": [
    {
      "id": "0193a5e3-0a00-7d10-8e22-7c3f4e5d6a71",
      "status": "accepted",
      "seq": 45,
      "result": { "id": "0193a5e3-0a00-7d10-8e22-7c3f4e5d6a72" }
    },
    {
      "id": "0193a5e3-0b00-7d10-8e22-7c3f4e5d6a73",
      "status": "conflicted",
      "code": "version_conflict",
      "message": "Someone changed this note first.",
      "result": {
        "current": [{ "kind": "note", "id": "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f", "version": 4 }]
      }
    }
  ]
}
```

- `accepted`: committed. `seq` is the scope's change log position once it committed; a pull that reaches it carries its effects. `result` is what it made, if anything.
- `rejected`: invalid, and never retried. `code` says why: `unknown_command`, `invalid_args`, `permission_denied`, `command_id_in_use`, `internal_error`, `command_too_large` (set by the client, above), or one of the host app's own.
- `conflicted`: a row in `base_versions` is at another version. Nothing was written (but see "Commands over several requests" below). `code` is `version_conflict` or a host app's own; `result.current` may list the rows' current versions. A person decides what happens next.

Every non-accepted receipt has a `code`; `message` is for people. A rejection never fails the batch: the response is `200` with one receipt per command.

**Write access.** Reading a scope does not mean changing it. The server asks the host app's write hook once per push: a caller who may read the scope but not write it gets every command `rejected` with `permission_denied`, and nothing runs; a replay still gets its first receipt. A handler still decides per row, rejecting with the same code.

**Unseen rows.** A command that reads, writes or deletes a row the caller may not see, or names one in `base_versions`, is `rejected` with `permission_denied` and writes nothing. The check comes before the version check, so the receipt is `{id, status, code}` and nothing more: never `conflicted`, never a `result` or a version. It is not stored: nothing ran, so the same command runs once the caller may see the row. A command may create a row its caller may not see; that is the host's call.

**Replays.** A command id the server has seen before gets its first receipt back, unchanged, and nothing runs again. Two concurrent replays serialise on the receipt's key, so one applies. An id already used in another scope is `rejected` with `command_id_in_use`, and reveals nothing about the other scope.

**Receipts and restores.** A receipt is stored in the same transaction as its command's writes, so a command that committed always replays. Receipts are part of the scope's data: a restore takes them back to the restored point with the rows. A command whose receipt predates that point still replays it. One that ran after it is forgotten, as its effects are: pushed again, it runs again against the restored data, and its receipt carries a `seq` in the new epoch. So a client's `sent` commands, pushed again after a `reset`, each apply once to the restored data.

**Commands over several requests.** Some hosts write only through an API where each request is its own transaction (Supabase: PostgREST). A command there may make several requests, and its receipt is stored in a transaction of its own. An adapter that runs commands this way guarantees:

- **Once.** The command id is claimed before the command writes, every write the command makes through its own client carries the claim, and a write carrying a claim it no longer holds is refused. A command with a committed change in the log is never run again: its claim is settled `accepted` if it can't be settled with its receipt (the request failed, its runner died), never given up. A resend replays. A request that left no change in the log (it wrote only tables that aren't synced, or made and deleted a row) counts as no write: such a command may run again.
- **Base versions with every write.** Each write checks `base_versions` atomically, under the scope's counter lock; a row moved only by this command itself is not moved. A command that writes nothing is checked once, before it runs.
- **Atomic within one request.** What a command writes in one request commits or rolls back whole. A host that needs a command all-or-nothing writes it in one request (one RPC).

It does not guarantee that a command is atomic across its requests:

- A command refused (`rejected`), or failing, after one of its requests committed keeps that write. Its receipt is the refusal (or `internal_error`), and the write reaches clients by pull like any other change.
- A command whose later write meets a moved base row is `conflicted`, and its earlier writes stay: "nothing was written" holds only for its first write.
- A command whose request fails after an earlier one committed, for a reason that says nothing about the command (a lost connection, a deadlock), is settled `accepted` without its later writes, and the push fails; the resend replays that receipt.

## Stream

`GET {base}/stream?scope=org_7f3a&scope=org_91bc` opens a server-sent events stream. It carries no data, only positions: one `seq` event per scope each time its `seq` or `epoch` moves, and one per scope when the stream opens. The frame is `event: seq` then `data:` with:

```json StreamEvent
{ "scope": "org_7f3a", "seq": 45, "epoch": "e1" }
```

The client pulls that scope when `seq` is past its own or `epoch` is not its own. An event says only that: every entry moves `seq` for every reader of the scope, whichever rows they may see, so a position tells a caller nothing about rows they may not see beyond "pull". Events can be coalesced or dropped: a later event says everything an earlier one did. The server sends a comment line (`: ping`) at least every 30 seconds.

When the stream is down, the client polls each scope (pull every 30 seconds) and retries the stream with backoff. Any error opening the stream, a 401 or 426 included, counts as down: the next pull's 401 or 426 is what stops syncing.

## Fetch

`POST {base}/fetch` reads rows of a scope by key, for a kind held on demand: at least one key and at most 100 in one request, or `400 invalid_request`.

```json FetchRequest
{
  "scope": "org_7f3a",
  "keys": [
    { "kind": "comment", "id": "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f" },
    { "kind": "attachment", "field": "task_id", "value": "0193a5e2-8d2b-7c4f-a011-6b2e3d4c5f60" }
  ]
}
```

- `{kind, id}`: that row.
- `{kind, field, value}`: every row of `kind` whose `data[field]` equals `value` (a string, number or boolean): a set by key, such as every attachment of a task. An adapter may answer `400 invalid_request` for a field it does not let callers ask by.

The answer is the current state of every row a key names that the caller may see (the same row hook as pull, so a key never reveals a row the caller can't), each row once, and the scope's position when it was read:

```json FetchResponse
{
  "scope": "org_7f3a",
  "seq": 45,
  "epoch": "e1",
  "rows": [
    {
      "kind": "comment",
      "id": "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f",
      "version": 2,
      "data": { "task_id": "0193a5e2-8d2b-7c4f-a011-6b2e3d4c5f60", "body": "Done." }
    }
  ]
}
```

A key that names nothing is answered with nothing: the set is empty, and that is complete. A key's rows are every row it names at `seq`; from then on the pull keeps them current, as long as the client names the kind in `kinds` from before it fetched (Partial pull, above). Rows that arrive both ways keep the higher version. An `epoch` other than the client's means its copy is out of date: it drops the answer and pulls, which resets. `401`, `403 scope_forbidden` and `400 invalid_request` work as for pull.

## Errors

A request that fails as a whole gets a non-2xx status and this body:

```json ErrorResponse
{ "error": { "code": "scope_forbidden", "message": "You can't read this scope." } }
```

| Status | `code`              | Client does                                                                     |
| ------ | ------------------- | ------------------------------------------------------------------------------- |
| 400    | `invalid_request`   | Reports a client bug; the push's commands become `rejected`, the rest go on.    |
| 401    | `unauthenticated`   | Stops syncing until the host app signs in again.                                |
| 403    | `scope_forbidden`   | Drops the scope's local copy; its pending commands become `rejected`.           |
| 413    | `batch_too_large`   | Sends smaller batches; a lone command becomes `rejected` (`command_too_large`). |
| 426    | `protocol_mismatch` | Stops syncing; the status names the versions the server speaks (Versions).      |
| 500    | `internal_error`    | Retries with backoff.                                                           |

A network failure, or a 5xx without this body, is retried with backoff like a 500. A failed push leaves its commands `sent`; they go again, and replays answer any that already ran.

## The outbox

The client keeps each command in an outbox, in order, until it is settled. Its states:

```mermaid
stateDiagram-v2
  [*] --> queued: applied locally
  queued --> sent: pushed
  sent --> sent: push failed, resent
  sent --> accepted: receipt
  sent --> rejected: receipt
  sent --> conflicted: receipt
  sent --> rejected: 400 invalid_request
  queued --> rejected: command_too_large
  sent --> rejected: 413 on a lone command
  queued --> rejected: 403 scope_forbidden
  sent --> rejected: 403 scope_forbidden
  queued --> superseded: edited or discarded
  rejected --> superseded: resolved
  conflicted --> superseded: resolved
  accepted --> [*]: a pull reached its seq, or a reset
```

- **queued**: applied locally, not yet pushed.
- **sent**: in a push with no receipt yet. Never edited while sent: wait for the receipt, or for a `400` or `403` that rejects it.
- **accepted**: the receipt said so. Shown as synced only now. Dropped once a pull in the same epoch reaches the receipt's `seq`, because server state now carries it, or on a `reset`.
- **rejected**, **conflicted**: the local effect is rolled back (it is no longer re-applied). Held for a person, who edits it (a new `queued` command; the old one becomes `superseded`) or discards it.
- **superseded**: replaced or discarded. Never sent again.

**Sync loop.** Push the queued and sent commands, then pull until `has_more` is false. After every pull the client rebuilds its view: server state, then every `queued` and `sent` command, and every `accepted` one whose `seq` the pull has not reached, re-applied on top, in order.

**Push on enqueue.** A queued command starts a sync by itself: the client waits 50 ms so a burst goes in one push, then syncs. A pending failure backoff holds it: the command goes with the retry, never before it. That includes a round already running when the 50 ms run out: the client waits for it, and if it fails, for its backoff. Every background sync waits the same way: a poll tick or a stream poke during a backoff, or during a round that fails, goes with the retry. Two do not wait: an explicit `sync()` call, and the network coming back online, since the failure being backed off was most likely the network.

**Many tabs.** One tab per database syncs and owns the outbox; the others hand it their commands. A follower's `run` settles like the syncing tab's own: it resolves once the command is on disk, and rejects if that disk write fails. The command then stays queued in the syncing tab's memory, shown in every tab and still pushed, but a crash before that push loses it.

## Loading

How the browser core holds a partial scope. Nothing here is on the wire, but every client follows it.

- **Held on disk, not in memory.** A kind's rows are read from disk the first time something reads or subscribes to it. Until then a read reports "not loaded", never "empty"; then it updates like any other change.
- **Bootstrap in order.** Eager and windowed kinds carry a priority. A scope bootstraps its first priority group, from `since=0` until `has_more` is false, and that group reads as loaded while the next ones arrive in pulls of their own. A group joins the others once caught up.
- **What is held in full.** The client records on disk each set it holds completely: a kind or a window once its group has caught up, an on-demand key once fetched in every scope it syncs. A read answered by a complete set sends no request; one that is not starts a fetch and reports "not loaded" until it lands. The record survives a reload and goes with a reset or a `403`; a reset drops the on-demand rows with it, except those a pending command of this client shows (Its own rows), keeps following every on-demand kind it followed, and a read fetches the rest again. A key is recorded only once some scope the client still syncs has answered it. A windowed kind cannot tell a key outside its windows from one that is not there, so a read by key reports loaded only for a row it holds by id.
- **A changed mode.** A kind whose mode or windows change starts again: the client clears its copy as for a new schema hash (D14) and bootstraps, since no pull says which held rows the new mode leaves out.
- **A changed schema hash, per kind.** With one schema hash per kind (D24), a kind whose hash changes is cleared and pulled again alone, from `since=0` with `kinds` naming it, and reads "not loaded" until it has caught up in every scope; the other kinds keep their place and stay readable. Until then accepted commands are dropped only at the reloading kind's place. A kind added to the hashes bootstraps the same way; one removed has its rows dropped.
- **Its own rows.** A row of an on-demand kind that a pending command of this client shows is kept when the pull brings it, and recorded by its id, so a row the client made doesn't vanish once synced.
- **Batched.** Reads of sets the client does not hold, made within a short window (the browser core: `batchMs`, 50 ms unless the app names one), go as one `fetch` per scope, each key once, up to 100 keys a request. A set already held in full, or already being fetched, sends nothing. `prefetch(kind, key)` starts a load before anything reads it (a hover, a route change) and settles once it is held, so the later read sends nothing; asked again while loading, it gives the same promise. It rejects only on its own fetch: when that request fails (the loop retries it on its backoff; a round that fails before the fetch is sent leaves it waiting) or the server refuses its key (a `400`: not retried, the round still succeeds, and a later ask of that key gives the same rejected promise at once). An ask made before the tab syncs (it has not led yet) is fetched once it does.
- **Bounded.** An on-demand kind keeps at most a set number of rows (the browser core: `max`, 1000 unless the app names one): past it, the sets fetched longest ago are dropped, with every row no other set holds. The bound holds as pulled rows join a followed set too.
- **Commands on rows not held** still go: an applier that throws because it read a row the client does not hold queues the command with no local effect, and the server decides. A kind still being read from disk is waited for first: if it turns out held in full, the throw is the applier's and the command is refused.
- **Bindings read the same way.** The React hooks and Vue composables return a read, `{ loaded, rows }`: the first render of a kind still on disk says not loaded, never an empty list. The React hook can suspend until loaded instead (`{ suspend: true }`), and throws a refused key's error to the nearest error boundary; the Vue composables have no suspend yet.

## Conformance

`pnpm conformance <base-url>` drives an adapter's demo app over these four routes and exits non-zero if any rule fails: ordering, `since`, tombstones, replayed command ids, version conflicts, epoch reset, scope isolation, write permission, batch too large (`413 batch_too_large` for a push over 200 commands and for one over 1 MiB), invalid input (`400 invalid_request` for a malformed pull query, push body and stream query), protocol version (a request without `tideline-protocol` is read as version 1; one with a version the server doesn't speak gets `426 protocol_mismatch` listing the server's version on pull, push and stream, and the refused push runs nothing), unknown command (a command name the app doesn't have is `rejected` with `unknown_command`, and the rest of its push still runs), filtered pull (a private note reaches neither the other writer nor the reader, not even as a tombstone), revoked row (a hidden note reaches the other writer and the reader as a tombstone, with no reset, while its owner keeps it), granted row (a private note shown later reaches them), unseen row write (the other writer's commands on a private note, with or without base versions, are `rejected` `permission_denied` with no `result`, and write nothing), windowed bootstrap (a pull naming only a window gets the rows in it and nothing about the rest), entering a window (a note reopened reaches a windowed pull), leaving a window (a note closed reaches it as a tombstone, with no reset, also from a `since` before the note was logged), on-demand fetch (a fetch by id and by field returns the notes it names and none the caller may not see, a pull naming the kind keeps them current, and a fetch of 101 keys is `400 invalid_request`), unasked kind (a pull naming other kinds gets no note, not even a tombstone), compacted bootstrap (a note renamed five times is on one page of a bootstrap paged by a small `limit`, at its current version), delete while behind (a client behind by several changes, one of them a delete, gets the tombstone), re-created row (a note hidden, deleted, made again and hidden again reaches the reader past the delete as nothing, not even a tombstone), tombstone horizon (once the scope's tombstones are pruned, a client from before the last one gets `reset: true` and one at it does not), limit cap (a pull asking for more than 2000 entries gets at most 2000), stream poke (one event per scope on a two-scope stream). With `TIDELINE_SEVERAL_REQUESTS=1` (`severalRequests` for `runConformance`), for an adapter whose commands may write in several requests ("Commands over several requests", above), it also checks those guarantees: own writes (a command whose second write meets a base row its first moved is accepted), moved base (a command whose base row moved is `conflicted` and writes nothing) and stopped after a write (a command rejected after its first write never makes its second, and a resend replays its receipt and runs nothing). `pnpm reference-server [port]` (default 4100) starts the reference server's demo to point it at. The demo app provides:

- **Four users**, as `authorization` header values: `TIDELINE_AUTH_A` (default `Bearer ann`), `TIDELINE_AUTH_A2` (default `Bearer dan`), `TIDELINE_AUTH_B` (default `Bearer bob`) and `TIDELINE_AUTH_READER` (default `Bearer cat`). Users A and A2 read and write scope `TIDELINE_SCOPE_A` (default `a`) and not scope B; user B reads and writes `TIDELINE_SCOPE_B` (default `b`) and not scope A; the reader reads both and writes neither.
- **A `note` kind** with eight commands, none with base-version rules of its own: `notes.create {id, title, private?, done?}` writes `{title}` and returns `{id}`, with `private: true` adds `private_to: <caller>` and with `done: true` adds `done: true`; `notes.set_done {id, done}` sets `done` and keeps the rest, or rejects `not_found`; `notes.rename {id, title}` sets the title and keeps the rest, or rejects `not_found`; `notes.delete {id}` deletes it; `notes.hide {id}` makes it private to the caller, with a visibility entry for every other reader of the scope (the demo knows its few users; a real host names only those who lose the row); `notes.show {id}` drops `private_to`; `notes.rename_pair {ids: [id, id], title, stop?}` renames the two notes one write (one request) each, rejects `not_found` at a missing one, and with `stop: true` rejects `stopped` after the first (only for the several-request checks); `notes.prune_tombstones {}` runs the host's tombstone retention on the scope now, pruning every tombstone and visibility entry logged so far. `notes.create` with `private: true` over an existing note rejects `already_exists`. User A2, `private`, `notes.hide` and `notes.show` are only needed for the four visibility checks, which an adapter without per-row visibility skips (below). A note with `private_to` is visible only to that user; every other note to every reader of the scope. One window, `note.open`: the notes whose `done` is not `true`. The five partial checks (`PARTIAL_CHECKS`) need the window, `done`, `notes.set_done` and the fetch route; an adapter without partial sync skips them. The compacted bootstrap, re-created row and tombstone horizon checks (`COMPACTION_CHECKS`) need one entry per row (re-created row also needs per-row visibility) and `notes.prune_tombstones`; an adapter whose log still adds an entry per change skips them.

The suite only adds notes, so it can run against a demo that already holds data, but nothing else may write to the two scopes while it runs. The tombstone horizon check prunes scope A's tombstones, so other clients of that scope reset on their next pull. An adapter that does not have a rule yet can leave its checks out by name: `TIDELINE_SKIP_CHECKS` (comma-separated) for `pnpm conformance`, `skip` for `runConformance`; skipped checks are listed, never passed. It never needs an epoch bump: a stale epoch, a missing one and `since` past the last `seq` each must reset.
