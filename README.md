# tideline

Local-first sync for the stack you already have. The browser keeps a copy of the data, reads it locally, shows a write at once and syncs it in the background. Other clients get the change live. Your server stays the authority: every write runs your own service code, behind your own sign-in and permissions.

It is a library, not a service: one wire protocol, one client, and a thin server adapter per stack.

## Install

```sh
pnpm add @tideline/drizzle @tideline/client @tideline/react   # Next + Drizzle; Django: uv add tideline-django
pnpm dlx @tideline/cli init                                   # writes the routes, the hooks file and the browser file
# then fill the three hooks it wrote: who is calling, who may read a scope, who may write to it
```

Step by step, with the first screen to convert: [Next.js + Drizzle](docs/install/skiff.md), [Django + React](docs/install/keel.md). Later versions: [Upgrading](docs/install/upgrading.md).

```mermaid
flowchart LR
  UI[your page] -->|useCollection, useCommand| C[local copy<br/>IndexedDB or SQLite]
  C -->|pull, push, stream| A[adapter routes in your app]
  A -->|your hooks: who, which scope, which rows| S[your services]
  S -->|write + change log, one transaction| DB[(your database)]
```

> **Status: 0.1, pre-1.0.** The protocol is at version 1 and every adapter passes the same conformance suite before a release. Until 1.0, a minor version may break the protocol; a patch never does.

## What you get

- **Instant reads and writes.** Pages read the local copy. A write shows at once and is replaced by the server's answer.
- **Offline.** Writes queue in an outbox and send when the connection is back. Each command carries an id, so a retry never runs twice.
- **Live.** A change one client commits reaches the others within a second or two, without polling.
- **Commands, not row patches.** The client sends a named command (`notes.create`) and your server runs its own function for that name. Validation and permissions stay where they are.
- **Many tabs, one sync.** Tabs on the same data share one local database; one of them syncs and the rest follow.
- **Phone too.** The same client runs in Expo on SQLite.

## Packages

| Package                                   | Registry  | What it is                                                                |
| ----------------------------------------- | --------- | ------------------------------------------------------------------------- |
| [`@tideline/client`](packages/client)     | npm       | The client: local store, outbox, sync loop, live stream, multi-tab        |
| [`@tideline/react`](packages/react)       | npm       | React hooks: `useCollection`, `useCommand`, `useSyncStatus`               |
| [`@tideline/vue`](packages/vue)           | npm       | The same three as Vue composables                                         |
| [`@tideline/drizzle`](adapters/drizzle)   | npm       | Server adapter for Drizzle on Postgres (Next.js route handlers)           |
| [`@tideline/supabase`](adapters/supabase) | npm       | Server adapter for Supabase                                               |
| [`tideline-django`](adapters/django)      | PyPI      | Server adapter for Django (Django Ninja)                                  |
| [`tideline/laravel`](adapters/laravel)    | Packagist | Server adapter for Laravel. Not published yet                             |
| [`@tideline/cli`](packages/cli)           | npm       | `tideline init`: writes the glue files into your app                      |
| [`@tideline/protocol`](packages/protocol) | npm       | Protocol types, JSON schema, a reference server and the conformance suite |

Every package ships at one shared version.

## Quick start

In a Next.js + Drizzle app or a Django app:

```sh
pnpm dlx @tideline/cli init
```

It finds your stack and writes the glue: the routes, the server hooks and a browser file. Then it prints the install command for the packages and the next steps. It creates files and appends marked blocks; it never overwrites yours. Add `--dry-run` to see the plan first.

Every hook it writes refuses until you fill it in, so nothing syncs by accident. You fill in three things.

**1. Who may sync what** (server). Your sign-in and your permissions:

```ts
// lib/tideline/server.ts
createTideline<User>({
  db,
  authenticate: async (req) => currentUser(req), // null answers 401
  canRead: async (user, scope) => isMember(user, scope),
  canWrite: async (user, scope) => isMember(user, scope),
  rows: async (tx, scope, kind, ids) => noteRows(tx, scope, ids),
  commands: {
    "notes.create": async (tx, args, { user, scope }) => createNote(tx, scope, args),
  },
});
```

**2. Record every write** (server). Your service logs the change in the same transaction as the write:

```ts
await recordChange(tx, { scope, kind: "note", id: note.id });
```

**3. Read and write locally** (browser):

```tsx
function Notes({ scope }: { scope: string }) {
  const notes = useCollection("note");
  const create = useCommand("notes.create");
  const status = useSyncStatus();

  return (
    <>
      <p>
        {status.online ? "online" : "offline"} · {status.pending} waiting
      </p>
      <button onClick={() => create(scope, { id: crypto.randomUUID(), title: "New note" })}>
        Add
      </button>
      <ul>
        {notes.map((note) => (
          <li key={note.id}>{note.data.title}</li>
        ))}
      </ul>
    </>
  );
}
```

A **scope** is whatever your app isolates data by: an org, a project, a user. A browser syncs whole scopes, and your hooks decide who may read or write each one.

## Docs

- [The protocol](docs/protocol.md): the whole contract on one page.
- [Glossary](GLOSSARY.md): scope, command, applier, change log.
- [Decisions](docs/architecture/decisions.md): why it is built this way.
- Install guides, step by step: [Next.js + Drizzle](docs/install/skiff.md), [Django + React](docs/install/keel.md), [Expo](docs/install/expo.md), [Laravel](docs/install/laravel.md). [Upgrading](docs/install/upgrading.md).
- [Changelog](CHANGELOG.md) and [how a release happens](docs/releasing.md).

## Writing an adapter

An adapter is three routes and a change log. Clone this repo, start your adapter's demo app, then run the suite against it:

```sh
pnpm bootstrap
pnpm conformance http://localhost:3000/api/tideline
```

`pnpm reference-server` starts the in-memory reference server to compare against.

The rules it checks are in [the protocol](docs/protocol.md), under "Conformance".

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report a security problem privately: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
