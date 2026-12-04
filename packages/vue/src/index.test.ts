// @vitest-environment jsdom
import "fake-indexeddb/auto";

import * as workers from "node:worker_threads";

import {
  collection,
  openClient,
  type ApplierTx,
  type Client,
  type Collections,
  type Network,
} from "@tideline/client";
import { createDemoServer } from "@tideline/protocol/demo";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type Component } from "vue";

import { createTideline } from "./index";

interface Note {
  title: string;
}

// The app's definitions: what each collection holds, and what each command does locally.
const collections = { note: collection<Note>() };
const appliers = {
  "notes.create": (tx: ApplierTx<typeof collections>, args: { id: string; title: string }) =>
    tx.put("note", args.id, { title: args.title }),
};

const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});

// jsdom has no Web Locks; Node's are the same API (missing from its types here).
Object.defineProperty(navigator, "locks", {
  value: (workers as unknown as { locks: LockManager }).locks,
});

let online = true;
const changes = new EventTarget();
const network: Network = {
  online: () => online,
  subscribe(onChange) {
    changes.addEventListener("change", onChange);
    return () => changes.removeEventListener("change", onChange);
  },
};
const setOnline = (value: boolean) => {
  online = value;
  changes.dispatchEvent(new Event("change"));
};

const opened: { close(): void }[] = [];
const mounted: { unmount(): void }[] = [];
afterEach(() => {
  for (const app of mounted.splice(0)) app.unmount();
  for (const o of opened.splice(0)) o.close();
  document.body.innerHTML = "";
  online = true;
});

let dbCount = 0;
/** The multi-tab client (D13), alone in its database, on the demo server as ann. */
async function open({ failing = false, defined = collections as Collections } = {}) {
  const server = createDemoServer();
  const client = await openClient({
    name: `tideline-vue-${++dbCount}`,
    schemaHash: "h1",
    url: "http://tideline.test",
    scopes: ["a"],
    headers: { authorization: "Bearer ann" },
    collections: defined,
    appliers,
    fetch: async (input, init) => {
      if (!online) throw new TypeError("Failed to fetch");
      if (failing) return new Response(null, { status: 500 });
      return server.handle(new Request(input, init));
    },
    network,
  });
  opened.push(client);
  return client;
}

const Notes = defineComponent(() => {
  const notes = useCollection("note");
  const create = useCommand("notes.create");
  const status = useSyncStatus();
  return () => [
    h(
      "ul",
      notes.value.rows.map((n) => h("li", { key: n.id }, n.data.title)),
    ),
    h(
      "p",
      `${status.value.online ? "online" : "offline"}, ${status.value.pending} pending${status.value.error ? ", failed" : ""}`,
    ),
    h(
      "button",
      { onClick: () => void create("a", { id: crypto.randomUUID(), title: "Hello" }) },
      "Add",
    ),
  ];
});

/** Mounts `inner` inside the Provider holding `client`. */
function mount(client: Client, inner: Component = Notes) {
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(() => h(Provider, { client }, () => h(inner)));
  app.mount(root);
  mounted.push(app);
  return root;
}

const text = (root: Element) => root.querySelector("p")!.textContent;
const items = (root: Element) => Array.from(root.querySelectorAll("li"), (li) => li.textContent);

it("shows a command's result at once and the sync status as it changes", async () => {
  const client = await open();
  const root = mount(client);
  expect(items(root)).toEqual([]);
  expect(text(root)).toBe("online, 0 pending");

  setOnline(false);
  await nextTick();
  expect(text(root)).toBe("offline, 0 pending");
  root.querySelector("button")!.click();
  await nextTick();
  expect(items(root)).toEqual(["Hello"]);
  await vi.waitFor(() => expect(text(root)).toBe("offline, 1 pending"));

  setOnline(true);
  await vi.waitFor(() => expect(text(root)).toBe("online, 0 pending"));
  expect(items(root)).toEqual(["Hello"]);
});

it("re-renders when the server sends rows", async () => {
  const client = await open();
  const root = mount(client);
  await client.store.write({
    put: [{ kind: "note", id: "n1", version: 1, data: { title: "From the server" } }],
  });
  await nextTick();
  expect(items(root)).toEqual(["From the server"]);
});

it("shows why the last sync failed, once the syncing tab starts", async () => {
  const client = await open({ failing: true });
  const root = mount(client);
  await vi.waitFor(() => expect(text(root)).toBe("online, 0 pending, failed"));
});

it("stops listening once the component unmounts", async () => {
  const client = await open();
  const root = mount(client);
  mounted.pop()!.unmount();
  // A write after unmount reaches no listener of this component: nothing renders, nothing throws.
  await client.store.write({
    put: [{ kind: "note", id: "n1", version: 1, data: { title: "Late" } }],
  });
  await nextTick();
  expect(root.innerHTML).toBe("");
});

it("refuses a client opened without a collection the composables are typed by", async () => {
  const client = await open({ defined: {} });
  const app = createApp(() => h(Provider, { client }));
  let error: unknown;
  app.config.errorHandler = (e) => void (error = e);
  app.mount(document.createElement("div"));
  mounted.push(app);
  expect(String(error)).toMatch(/collection "note"/);
});

it("reports a kind not loaded on the first render, never an empty list", async () => {
  const client = await open();
  const seen: unknown[] = [];
  const Probe = defineComponent(() => {
    const notes = useCollection("note");
    return () => (seen.push(notes.value), null);
  });
  mount(client, Probe);
  expect(seen[0]).toEqual({ loaded: false, rows: [] });
  await vi.waitFor(() => expect(seen.at(-1)).toEqual({ loaded: true, rows: [] }));
});

it("refuses a composable outside the Provider", () => {
  const app = createApp(defineComponent(() => (useCollection("note"), () => null)));
  let error: unknown;
  app.config.errorHandler = (e) => void (error = e);
  app.config.warnHandler = () => {};
  app.mount(document.createElement("div"));
  mounted.push(app);
  expect(String(error)).toMatch(/inside <Provider>/);
});

/** Compile-time checks, never run: `pnpm typecheck` fails if these stop holding. */
export function typedComposables() {
  const notes = useCollection("note");
  expectTypeOf(notes.value.loaded).toEqualTypeOf<boolean>();
  expectTypeOf(notes.value.rows[0]!.data).toEqualTypeOf<Note>();
  useCollection("note", { field: "title", value: "Hello" });
  // @ts-expect-error not a collection
  useCollection("task");

  const create = useCommand("notes.create");
  expectTypeOf(create).parameter(1).toEqualTypeOf<{ id: string; title: string }>();
  // @ts-expect-error args missing a field
  void create("a", { id: "n1" });
  // @ts-expect-error not a command
  useCommand("notes.archive");
}
