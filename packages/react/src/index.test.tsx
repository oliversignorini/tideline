// @vitest-environment jsdom
import "fake-indexeddb/auto";

import * as workers from "node:worker_threads";

import {
  collection,
  openClient,
  type ApplierTx,
  type Collections,
  type Network,
} from "@tideline/client";
import { PROTOCOL_HEADER } from "@tideline/protocol";
import { createDemoServer } from "@tideline/protocol/demo";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { Component, Suspense, type ReactNode } from "react";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";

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
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const o of opened.splice(0)) o.close();
  online = true;
});

let dbCount = 0;
/** The multi-tab client (D13), alone in its database, on the demo server as ann. */
async function open({
  server = createDemoServer(),
  failing = false,
  defined = collections as Collections,
  version = undefined as string | undefined,
} = {}) {
  const client = await openClient({
    name: `tideline-react-${++dbCount}`,
    schemaHash: "h1",
    url: "http://tideline.test",
    scopes: ["a"],
    headers: { authorization: "Bearer ann" },
    collections: defined,
    appliers,
    fetch: async (input, init) => {
      if (!online) throw new TypeError("Failed to fetch");
      if (failing) return new Response(null, { status: 500 });
      const req = new Request(input, init);
      // A client built against another protocol version.
      if (version) req.headers.set(PROTOCOL_HEADER, version);
      return server.handle(req);
    },
    network,
  });
  opened.push(client);
  return client;
}

function Notes() {
  const { rows: notes } = useCollection("note");
  const create = useCommand("notes.create");
  const { online, pending, error } = useSyncStatus();
  return (
    <>
      <ul>
        {notes.map((n) => (
          <li key={n.id}>{n.data.title}</li>
        ))}
      </ul>
      <p>{`${online ? "online" : "offline"}, ${pending} pending${error ? ", failed" : ""}`}</p>
      <button onClick={() => void create("a", { id: crypto.randomUUID(), title: "Hello" })}>
        Add
      </button>
    </>
  );
}

it("shows a command's result at once and the sync status as it changes", async () => {
  const client = await open();
  render(
    <Provider client={client}>
      <Notes />
    </Provider>,
  );
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  screen.getByText("online, 0 pending");

  act(() => setOnline(false));
  screen.getByText("offline, 0 pending");
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(screen.getByRole("listitem").textContent).toBe("Hello");
  await screen.findByText("offline, 1 pending");

  act(() => setOnline(true));
  await screen.findByText("online, 0 pending");
  expect(screen.getByRole("listitem").textContent).toBe("Hello");
});

it("re-renders when the server sends rows", async () => {
  const client = await open();
  render(
    <Provider client={client}>
      <Notes />
    </Provider>,
  );
  act(() => {
    void client.store.write({
      put: [{ kind: "note", id: "n1", version: 1, data: { title: "From the server" } }],
    });
  });
  expect(screen.getByRole("listitem").textContent).toBe("From the server");
});

it("shows why the last sync failed, once the syncing tab starts", async () => {
  const client = await open({ failing: true });
  render(
    <Provider client={client}>
      <Notes />
    </Provider>,
  );
  await screen.findByText("online, 0 pending, failed");
});

function UpdateBanner() {
  const { protocolMismatch } = useSyncStatus();
  return (
    <p>
      {protocolMismatch
        ? `update the app: the server speaks ${protocolMismatch.supported}`
        : "up to date"}
    </p>
  );
}

it("shows a protocol mismatch so the app can ask the user to update", async () => {
  const client = await open({ version: "2" });
  render(
    <Provider client={client}>
      <UpdateBanner />
    </Provider>,
  );
  await screen.findByText("update the app: the server speaks 1");
});

it("refuses a client opened without a collection the hooks are typed by", async () => {
  const client = await open({ defined: {} });
  expect(() => render(<Provider client={client} />)).toThrow(/collection "note"/);
});

it("reports a kind not loaded on the first render, never an empty list", async () => {
  const client = await open();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider client={client}>{children}</Provider>
  );
  const { result } = renderHook(() => useCollection("note"), { wrapper });
  expect(result.current).toEqual({ loaded: false, rows: [] });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.rows).toEqual([]); // loaded, and empty
});

const onDemand = { note: collection<Note>({ mode: "on_demand" }) };
const lazy = createTideline({ collections: onDemand, appliers });

function Titled({ title }: { title: string }) {
  const { rows } = lazy.useCollection("note", { field: "title", value: title }, { suspend: true });
  if (!rows.length) return <p>no notes</p>;
  return (
    <ul>
      {rows.map((n) => (
        <li key={n.id}>{n.data.title}</li>
      ))}
    </ul>
  );
}

it("suspends while an on-demand set is not loaded: the fallback, never the empty state", async () => {
  const server = createDemoServer();
  await server.handle(
    new Request("http://tideline.test/push", {
      method: "POST",
      headers: { authorization: "Bearer ann", "content-type": "application/json" },
      body: JSON.stringify({
        scope: "a",
        commands: [
          {
            id: crypto.randomUUID(),
            name: "notes.create",
            args: { id: "0193a5e2-0000-7000-8000-000000000001", title: "rope" },
          },
        ],
      }),
    }),
  );
  const client = await open({ server, defined: onDemand });
  const empty: string[] = [];
  const observer = new MutationObserver(() => {
    if (document.body.textContent?.includes("no notes")) empty.push("seen");
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  render(
    <lazy.Provider client={client}>
      <Suspense fallback={<p>loading</p>}>
        <Titled title="rope" />
      </Suspense>
    </lazy.Provider>,
  );
  screen.getByText("loading");
  expect((await screen.findByRole("listitem")).textContent).toBe("rope");
  observer.disconnect();
  expect(empty).toEqual([]);
});

class Boundary extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    return this.state.error ? <p>{`failed: ${this.state.error.message}`}</p> : this.props.children;
  }
}

it("hands a key the server refuses to the error boundary, never suspending for good", async () => {
  const client = await open({ defined: onDemand });
  vi.spyOn(console, "error").mockImplementation(() => {});
  let renders = 0;
  function ById() {
    renders++;
    lazy.useCollection("note", { id: "not-a-uuid" }, { suspend: true });
    return <p>loaded</p>;
  }
  render(
    <lazy.Provider client={client}>
      <Boundary>
        <Suspense fallback={<p>loading</p>}>
          <ById />
        </Suspense>
      </Boundary>
    </lazy.Provider>,
  );
  await screen.findByText(/^failed: /);
  const settled = renders;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(renders).toBe(settled);
});

it("refuses a hook outside the Provider", () => {
  expect(() => renderHook(() => useCollection("note"))).toThrow(/inside <Provider>/);
});

/** Compile-time checks, never run: `pnpm typecheck` fails if these stop holding. */
export function typedHooks() {
  const notes = useCollection("note");
  expectTypeOf(notes.loaded).toEqualTypeOf<boolean>();
  expectTypeOf(notes.rows[0]!.data).toEqualTypeOf<Note>();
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

/** openClient takes the typed appliers, and only appliers. */
export function typedOpenClient() {
  const options = { name: "t", schemaHash: "h", url: "/", scopes: ["a"], collections };
  void openClient({ ...options, appliers });
  // @ts-expect-error not an applier
  void openClient({ ...options, appliers: { bogus: (a: string, b: number) => a + b } });
}

/** Appliers write what the collection definitions say. */
export function typedAppliers(tx: ApplierTx<typeof collections>) {
  expectTypeOf(tx.get("note", "n1")!.data).toEqualTypeOf<Note>();
  // @ts-expect-error a note has no body
  tx.put("note", "n1", { body: "x" });
  // @ts-expect-error not a collection
  tx.put("task", "t1", {});
}
