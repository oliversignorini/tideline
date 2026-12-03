# Glossary

- **Scope**: what the host app isolates data by (an org, a project, a user). A browser syncs scopes, whole or in part (D21); the host decides who may read or write each one (D8).
- **Command**: a named write, `{id, name, args, base_versions}`. The server runs its own service function for the name; the command id is the idempotency key (D6, D11).
- **Applier**: the browser's local version of a command, run at once for the instant result and re-run on top of each pull until the server answers. Pure: everything from its transaction and its args (D6, D10).
- **Change log**: one row per committed change, `(scope, seq, kind, object_id, version)`, written in the same transaction as the change; pull reads it `since=<seq>` (D7).
- **Claim**: on Supabase, a command id taken for one run before its handler writes: a receipt row with no receipt yet and a token. The command's writes carry the token, the change-log trigger refuses a write without it, and the run settles the claim with its receipt (D20).
- **Syncing tab** (or **leader**): of the browser tabs sharing one local database, the one holding its Web Lock. It alone syncs with the server and writes to disk (D13).
- **Follower**: any other tab on that database. It reads the leader's changes over a BroadcastChannel and sends the leader its commands.
- **Takeover**: when the leader closes or dies, the browser frees the lock and a waiting follower becomes the leader, rereading disk first.
- **Collection definition**: an app's statement of what one kind's rows hold, `collection<Note>()`, and how the kind loads. The data is typed only: it types appliers, the React hooks and the Vue composables; the server still validates (D17, D21).
- **Load mode**: how a client holds a kind: eager (every row), windowed (rows in named windows) or on demand (rows fetched by key) (D21).
- **Window**: a named subset of one kind the host declares, `task.open`, decided per row from the row as it is now. A row leaving one reaches the client as a tombstone (D21).
- **Partial pull**: a pull naming `kinds` or `windows`; it sends nothing of any other kind (D21).
- **Fetch**: `POST fetch`, the rows of an on-demand kind by `{kind, id}` or `{kind, field, value}` (D21).
- **Set held in full** (or **record**): a set the browser knows it holds completely, a kind, a window or a fetched key, so a read of it is answered locally; recorded on disk (D21).
- **Bootstrap group**: the eager and windowed kinds of one priority, bootstrapped together and readable once caught up while later groups still arrive (D21).
- **Sync status**: online, the commands the server has not answered, and the syncing tab's last round error. Every tab has one; followers hear the error from the leader.
- **Visibility**: whether one caller may see one row of a scope they read, as the host's row hook answers it. Pull leaves out what the caller may not see (D19).
- **Visibility entry**: a change log entry for one row and one user, logged when that user's visibility of the row changes; only that user's pulls name the row, as a tombstone or as the row (D19).
