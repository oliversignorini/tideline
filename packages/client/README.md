# @tideline/client

The client for [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have. It keeps a local copy of your data (IndexedDB in the browser, SQLite in Expo), queues writes in an outbox, syncs with your server and listens for live changes. Tabs on the same data share one copy.

```sh
pnpm add @tideline/client
```

```ts
import { collection, openClient, type ApplierTx } from "@tideline/client";

interface Note {
  title: string;
}

const collections = { note: collection<Note>() };
type Tx = ApplierTx<typeof collections>;

// Each command's instant local result; the server's answer replaces it.
const appliers = {
  "notes.create": (tx: Tx, args: { id: string; title: string }) =>
    tx.put("note", args.id, { title: args.title }),
};

const client = await openClient({
  name: `tideline-${userId}`, // one local database per user
  schemaHash: "1", // bump it when the local shape changes: the local copy clears and pulls again
  url: "/api/tideline", // where your server adapter is mounted
  scopes: [orgId],
  collections,
  appliers,
});
```

`schemaHash` can also be one entry per synced kind (`{ note: "1", task: "1" }`): bumping one clears and pulls again only that kind. That pulls with `kinds=` (protocol D23), which needs an adapter that accepts kinds; none in this repo does yet, so keep a string until yours does.

Most apps use it through [`@tideline/react`](https://www.npmjs.com/package/@tideline/react) or [`@tideline/vue`](https://www.npmjs.com/package/@tideline/vue). In Expo, pass `storage: await openSqliteStorage(db)` with an expo-sqlite database.

The browser needs IndexedDB and Web Locks (https or localhost).

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme) · [protocol](https://github.com/oliversignorini/tideline/blob/main/docs/protocol.md) · [Expo guide](https://github.com/oliversignorini/tideline/blob/main/docs/install/expo.md)

MIT
