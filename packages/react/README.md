# @tideline/react

React bindings for [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have. A `Provider` and three hooks, typed from your own collections and appliers.

```sh
pnpm add @tideline/client @tideline/react
```

```tsx
import { createTideline } from "@tideline/react";

export const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});

function Notes({ scope }: { scope: string }) {
  const notes = useCollection("note"); // reads the local copy
  const create = useCommand("notes.create"); // shows at once, syncs in the background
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
        {notes.rows.map((note) => (
          <li key={note.id}>{note.data.title}</li>
        ))}
      </ul>
    </>
  );
}
```

`useCollection` returns `{ loaded, rows }`. Until the rows are on hand `loaded` is false and `rows` is empty: that is "not loaded", not "empty", so never show an empty state ("no comments") until `loaded` is true.

### Loading on demand

A kind defined `collection({ mode: "on_demand" })` downloads only the sets you read by key. Reads made within 50 ms of each other go to the server as one request (`batchMs` on `openClient` changes the window), so a list whose rows each read their own comments sends one request, not one per row. Start a load early, on a hover or a route change, with `client.prefetch(kind, key)`: the read that follows sends nothing.

The pattern: while not loaded render nothing, then fade the content in; show a spinner only if loading takes long (Linear waits four seconds). Pass `{ suspend: true }` to let the nearest `<Suspense>` hold the fallback:

```tsx
import { Suspense, useEffect, useState } from "react";

function Comments({ noteId }: { noteId: string }) {
  const { rows } = useCollection("comment", { field: "note", value: noteId }, { suspend: true });
  if (!rows.length) return <p>No comments</p>; // only ever shown once loaded
  return (
    <ul className="fade-in">
      {rows.map((c) => (
        <li key={c.id}>{c.data.body}</li>
      ))}
    </ul>
  );
}

function Spinner() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 4000);
    return () => clearTimeout(timer);
  }, []);
  return late ? <p>Loading…</p> : null;
}

<Suspense fallback={<Spinner />}>
  <Comments noteId={note.id} />
</Suspense>;
```

Without `suspend`, branch on `loaded` yourself: `if (!comments.loaded) return null;`. An on-demand kind read without a key never loads; give it a key before suspending on it.

Wrap the pages that read them in `<Provider client={client}>`, with a client from [`@tideline/client`](https://www.npmjs.com/package/@tideline/client)'s `openClient`. `pnpm dlx @tideline/cli init` writes this file for you.

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme)

MIT
