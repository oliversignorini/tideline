// The notes demo (`/`); `vue.ts` is its Vue twin (`/vue.html`). Its query string settings:
// `./config.ts`.
import { openClient } from "@tideline/client";
import { createTideline } from "@tideline/react";
import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";

import { demoConfig } from "./config";
import { appliers, collections } from "./notes";

const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});

const { user, scope, device, url, schemaHash, headers } = demoConfig(location.search);

function Notes() {
  const { rows: notes } = useCollection("note");
  const status = useSyncStatus();
  const create = useCommand("notes.create");
  const rename = useCommand("notes.rename");
  const remove = useCommand("notes.delete");
  const [title, setTitle] = useState("");
  const [failed, setFailed] = useState<string>();

  // The client pushes by itself. A rejected run is a real failure: the applier threw or the
  // command could not be saved, so it will never be sent. Show it.
  const send = (queued: Promise<unknown>) =>
    queued.then(
      () => setFailed(undefined),
      (error: unknown) => setFailed(error instanceof Error ? error.message : String(error)),
    );

  const add = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    void send(create(scope, { id: crypto.randomUUID(), title: title.trim() }));
    setTitle("");
  };

  return (
    <main>
      <h1>Notes</h1>
      <p role="status">
        <span>{status.online ? "online" : "offline"}</span> · <span>{status.pending} waiting</span>
        {status.error ? (
          <span>
            {" "}
            · {status.error instanceof Error ? status.error.message : String(status.error)}
          </span>
        ) : null}
      </p>
      {failed ? <p role="alert">Not saved: {failed}</p> : null}
      <form onSubmit={add}>
        <input aria-label="New note" value={title} onChange={(e) => setTitle(e.target.value)} />
        <button>Add</button>
      </form>
      <ul>
        {[...notes]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((note) => (
            <li key={note.id}>
              {/* Keyed by title, so another window's rename replaces what is shown. */}
              <input
                key={note.data.title}
                aria-label={`Note: ${note.data.title}`}
                defaultValue={note.data.title}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                onBlur={(e) => {
                  const next = e.currentTarget.value.trim();
                  if (next && next !== note.data.title)
                    void send(rename(scope, { id: note.id, title: next }));
                }}
              />{" "}
              {note.version === 0 ? <small>not sent</small> : null}{" "}
              <button
                aria-label={`Delete ${note.data.title}`}
                onClick={() => void send(remove(scope, { id: note.id }))}
              >
                Delete
              </button>
            </li>
          ))}
      </ul>
    </main>
  );
}

const client = await openClient({
  name: `tideline-demo-${user}-${scope}-${device}`,
  schemaHash,
  url,
  scopes: [scope],
  headers,
  collections,
  appliers,
});
createRoot(document.getElementById("root")!).render(
  <Provider client={client}>
    <Notes />
  </Provider>,
);
