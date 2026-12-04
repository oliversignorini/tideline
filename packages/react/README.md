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
        {notes.map((note) => (
          <li key={note.id}>{note.data.title}</li>
        ))}
      </ul>
    </>
  );
}
```

Wrap the pages that read them in `<Provider client={client}>`, with a client from [`@tideline/client`](https://www.npmjs.com/package/@tideline/client)'s `openClient`. `pnpm dlx @tideline/cli init` writes this file for you.

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme)

MIT
