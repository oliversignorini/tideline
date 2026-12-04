// The notes demo's Vue twin (`/vue.html`): the same page as `main.tsx`, on `@tideline/vue`.
// Render functions, not single-file components, so the demo needs no Vue compiler.
import { openClient } from "@tideline/client";
import { createTideline } from "@tideline/vue";
import { createApp, defineComponent, h, ref } from "vue";

import { demoConfig } from "./config";
import { appliers, collections } from "./notes";

const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});

const { user, scope, device, url, schemaHash, headers } = demoConfig(location.search);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const Notes = defineComponent(() => {
  const notes = useCollection("note");
  const status = useSyncStatus();
  const create = useCommand("notes.create");
  const rename = useCommand("notes.rename");
  const remove = useCommand("notes.delete");
  const title = ref("");
  const failed = ref<string>();

  // The client pushes by itself. A rejected run is a real failure: the applier threw or the
  // command could not be saved, so it will never be sent. Show it.
  const send = (queued: Promise<unknown>) =>
    queued.then(
      () => (failed.value = undefined),
      (error: unknown) => (failed.value = message(error)),
    );

  const add = (event: Event) => {
    event.preventDefault();
    if (!title.value.trim()) return;
    void send(create(scope, { id: crypto.randomUUID(), title: title.value.trim() }));
    title.value = "";
  };

  return () =>
    h("main", [
      h("h1", "Notes"),
      h("p", { role: "status" }, [
        h("span", status.value.online ? "online" : "offline"),
        " · ",
        h("span", `${status.value.pending} waiting`),
        status.value.error ? h("span", ` · ${message(status.value.error)}`) : null,
      ]),
      failed.value ? h("p", { role: "alert" }, `Not saved: ${failed.value}`) : null,
      h("form", { onSubmit: add }, [
        h("input", {
          "aria-label": "New note",
          value: title.value,
          onInput: (e: Event) => (title.value = (e.target as HTMLInputElement).value),
        }),
        h("button", "Add"),
      ]),
      h(
        "ul",
        [...notes.value.rows]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((note) =>
            h("li", { key: note.id }, [
              // Keyed by title, so another window's rename replaces what is shown.
              h("input", {
                key: note.data.title,
                "aria-label": `Note: ${note.data.title}`,
                // Not `value`: Vue resets that on every render, losing an edit in progress.
                defaultValue: note.data.title,
                onKeydown: (e: KeyboardEvent) =>
                  e.key === "Enter" && (e.target as HTMLInputElement).blur(),
                onBlur: (e: FocusEvent) => {
                  const next = (e.target as HTMLInputElement).value.trim();
                  if (next && next !== note.data.title)
                    void send(rename(scope, { id: note.id, title: next }));
                },
              }),
              " ",
              note.version === 0 ? h("small", "not sent") : null,
              " ",
              h(
                "button",
                {
                  "aria-label": `Delete ${note.data.title}`,
                  onClick: () => void send(remove(scope, { id: note.id })),
                },
                "Delete",
              ),
            ]),
          ),
      ),
    ]);
});

const client = await openClient({
  name: `tideline-demo-${user}-${scope}-${device}`,
  schemaHash,
  url,
  scopes: [scope],
  headers,
  collections,
  appliers,
});
createApp(() => h(Provider, { client }, () => h(Notes))).mount("#root");
