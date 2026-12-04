# @tideline/drizzle

Server adapter for [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have, on Drizzle and Postgres. It serves the protocol's three routes (pull, push, stream) as web `Request` handlers, so it drops into a Next.js route.

```sh
pnpm add @tideline/drizzle
```

`pnpm dlx @tideline/cli init` writes the three files below for you.

**Tables.** Add the change log, counters and receipts to your schema, then make and run the migration:

```ts
// lib/db/schema.ts
export * from "@tideline/drizzle/schema";
```

**Hooks.** Your sign-in, your permissions, your rows and your commands:

```ts
import { CommandError, createTideline } from "@tideline/drizzle";

export const sync = createTideline<User>({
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

**Routes.**

```ts
// app/api/tideline/[...path]/route.ts
export const dynamic = "force-dynamic";
export const GET = (req: Request) => sync.GET(req);
export const POST = (req: Request) => sync.POST(req);
```

**Record every write.** Each service that writes a synced table logs the change in the same transaction, whoever called it (a command, your REST API, a Server Action):

```ts
import { recordChange } from "@tideline/drizzle";

await recordChange(tx, { scope, kind: "note", id: note.id });
```

The adapter never decides who may see or change a row: it asks your hooks.

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme) · [step-by-step guide](https://github.com/oliversignorini/tideline/blob/main/docs/install/skiff.md) · [protocol](https://github.com/oliversignorini/tideline/blob/main/docs/protocol.md)

MIT
