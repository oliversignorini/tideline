// Partial sync in the browser core (docs/protocol.md, "Partial pull", "Fetch" and "Loading").
import "fake-indexeddb/auto";

import type { Row } from "@tideline/protocol";
import { createDemoServer, notesCommands } from "@tideline/protocol/demo";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collection,
  openCommands,
  openIndexedDbStorage,
  openLocalStore,
  openOutbox,
  openSync,
  type Applier,
  type Collections,
  type Storage,
} from "./index";

let dbCount = 0;
const freshName = () => `tideline-partial-${++dbCount}`;
const URL_BASE = "http://tideline.test";
type Server = ReturnType<typeof createDemoServer>;

const appliers: Record<string, Applier> = {
  "notes.create": (tx, args) => tx.put("note", args.id as string, { title: args.title }),
  "notes.rename": (tx, args) => {
    const n = tx.get("note", args.id as string);
    if (!n) throw new Error("No such note.");
    tx.put("note", args.id as string, { ...n.data, title: args.title });
  },
};

/** The demo server with a second kind, `task`, so two kinds can load apart. */
const twoKinds = () =>
  createDemoServer({
    commands: {
      ...notesCommands,
      "tasks.create": (tx, args) => tx.put("task", args.id as string, { title: args.title }),
    },
  });

/** Pushes straight to the server as ann (or `user`, in `scope`): another client's write. */
async function elsewhere(
  server: Server,
  name: string,
  args: Record<string, unknown>,
  { scope = "a", user = "ann" } = {},
) {
  const res = await server.handle(
    new Request(`${URL_BASE}/push`, {
      method: "POST",
      headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
      body: JSON.stringify({ scope, commands: [{ id: crypto.randomUUID(), name, args }] }),
    }),
  );
  const { results } = (await res.json()) as { results: { status: string }[] };
  expect(results[0]!.status).toBe("accepted");
}

/** Storage that counts each kind's disk reads. */
function counting(storage: Storage) {
  const reads: string[] = [];
  const wrapped: Storage = {
    ...storage,
    getAll: (store, prefix) => {
      if (store === "rows") reads.push(prefix ?? "*");
      return storage.getAll(store, prefix);
    },
  };
  return { storage: wrapped, reads };
}

const opened: { close(): void }[] = [];
afterEach(() => {
  for (const o of opened.splice(0)) o.close();
});

async function open({
  server = createDemoServer(),
  name = freshName(),
  collections,
  hold,
  schemaHash = "h1",
  scopes = ["a"],
  user = "ann",
  slowDisk = 0,
}: {
  server?: Server;
  name?: string;
  collections: Collections;
  schemaHash?: string | Record<string, string>;
  scopes?: string[];
  user?: string;
  /** Holds back pulls whose query matches, until the promise settles. */
  hold?: { match: RegExp; until: Promise<void> };
  /** Makes every disk write take this many ms longer, as on a loaded CI runner. */
  slowDisk?: number;
}) {
  const idb = await openIndexedDbStorage(name);
  const disk = counting(
    slowDisk
      ? {
          ...idb,
          write: async (ops) => {
            await new Promise((r) => setTimeout(r, slowDisk));
            return idb.write(ops);
          },
        }
      : idb,
  );
  const store = await openLocalStore({ storage: disk.storage, schemaHash, collections });
  const outbox = await openOutbox(disk.storage);
  const commands = openCommands({ store, outbox, appliers });
  const requests: string[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const { pathname, search } = new URL(req.url);
    requests.push(`${req.method} ${pathname}${decodeURIComponent(search)}`);
    if (hold && hold.match.test(`${pathname}${decodeURIComponent(search)}`)) await hold.until;
    return server.handle(req);
  };
  const sync = await openSync({
    url: URL_BASE,
    scopes,
    live: false,
    headers: { authorization: `Bearer ${user}` },
    storage: disk.storage,
    store,
    outbox,
    commands,
    collections,
    fetch,
  });
  opened.push(sync, disk.storage);
  return { server, name, store, outbox, commands, sync, requests, reads: disk.reads };
}

// Fetch keys are UUIDs.
const [N1, N2, N3, T1] = [1, 2, 3, 4].map(
  (n) => `0193a5e2-0000-7000-8000-${String(n).padStart(12, "0")}`,
) as [string, string, string, string];

const titles = (rows: readonly Row[]) => rows.map((r) => r.data.title).sort();

describe("held on disk, not in memory", () => {
  it("reads a kind from disk the first time it is read, and not the other kinds", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "note" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const collections = { note: collection(), task: collection() };
    const first = await open({ server, collections });
    await first.sync.sync();
    first.sync.close();

    const again = await open({ server, name: first.name, collections });
    expect(again.reads).toEqual([]); // opening reads no rows
    const notes = again.store.collection("note");
    const listener = vi.fn();
    notes.subscribe(listener);
    expect(notes.read()).toEqual({ loaded: false, rows: [] }); // not loaded, never "empty"
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["note"]);
    expect(listener).toHaveBeenCalled();
    expect(again.reads).toEqual(["note/"]);
  });
});

describe("bootstrap in order", () => {
  it("reads the first group while a later group is still arriving", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "note" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const c = await open({
      server,
      collections: {
        note: collection({ priority: 0 }),
        task: collection({ priority: 1 }),
      },
      hold: { match: /kinds=task/, until },
    });
    const syncing = c.sync.sync();
    const notes = c.store.collection("note");
    const tasks = c.store.collection("task");
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["note"]);
    expect(tasks.read().loaded).toBe(false);
    release();
    await syncing;
    expect(titles(tasks.read().rows)).toEqual(["task"]);
    expect(tasks.read().loaded).toBe(true);
    // Caught up, the two groups pull as one.
    const before = c.requests.length;
    await c.sync.sync();
    expect(c.requests.slice(before)).toEqual([expect.stringMatching(/kinds=note,task/)]);
  });
});

describe("a windowed kind", () => {
  it("holds only the rows in its window and stays current as rows enter and leave it", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "open" });
    await elsewhere(server, "notes.create", { id: N2, title: "done", done: true });
    const c = await open({
      server,
      collections: { note: collection({ mode: "windowed", windows: ["open"] }) },
    });
    await c.sync.sync();
    const notes = c.store.collection("note");
    expect(c.requests[0]).toMatch(/windows=note\.open/);
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["open"]);

    await elsewhere(server, "notes.set_done", { id: N1, done: true });
    await elsewhere(server, "notes.set_done", { id: N2, done: false });
    await c.sync.sync();
    expect(titles(notes.read().rows)).toEqual(["done"]);
  });
});

describe("an on-demand kind", () => {
  it("downloads nothing until read by key, then fetches it and keeps it current", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "wanted" });
    await elsewhere(server, "notes.create", { id: N2, title: "unwanted" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    await c.sync.sync();
    expect(c.requests[0]).toBe("GET /pull?scope=a&kinds=");
    expect(c.requests.some((r) => /kinds=note/.test(r))).toBe(false);
    const notes = c.store.collection("note");
    expect(notes.read().rows).toEqual([]);

    expect(notes.read({ id: N1 }).loaded).toBe(false);
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));
    expect(titles(notes.read({ id: N1 }).rows)).toEqual(["wanted"]);
    expect(c.requests.filter((r) => r.startsWith("POST /fetch"))).toHaveLength(1);

    await elsewhere(server, "notes.rename", { id: N1, title: "renamed" });
    await elsewhere(server, "notes.rename", { id: N2, title: "still unwanted" });
    await c.sync.sync();
    expect(c.requests.at(-1)).toMatch(/kinds=note/);
    expect(titles(notes.read().rows)).toEqual(["renamed"]); // n2 is not held
  });

  it("keeps a set by key current as rows join it", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "rope" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    await c.sync.sync();
    const notes = c.store.collection("note");
    const key = { field: "title", value: "rope" };
    notes.read(key);
    await vi.waitFor(() => expect(notes.read(key).loaded).toBe(true));
    await elsewhere(server, "notes.create", { id: N2, title: "rope" });
    await c.sync.sync();
    expect(
      notes
        .read(key)
        .rows.map((r) => r.id)
        .sort(),
    ).toEqual([N1, N2]);
  });

  it("records a complete set on disk: after a reload a repeat read sends no request", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "rope" });
    const collections = { note: collection({ mode: "on_demand" }) };
    const first = await open({ server, collections });
    const key = { field: "title", value: "nothing has this title" };
    first.store.collection("note").read(key);
    await vi.waitFor(() => expect(first.store.collection("note").read(key).loaded).toBe(true));
    expect(first.store.collection("note").read(key).rows).toEqual([]); // empty, and known to be
    first.sync.close();

    const again = await open({ server, name: first.name, collections });
    await again.sync.sync();
    const notes = again.store.collection("note");
    notes.read(key);
    await vi.waitFor(() => expect(notes.read(key).loaded).toBe(true));
    await again.sync.sync();
    expect(again.requests.some((r) => r.startsWith("POST /fetch"))).toBe(false);
  });

  it("keeps its place in the log across a reload when every kind is on demand", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "rope" });
    const collections = { note: collection({ mode: "on_demand" }) };
    const first = await open({ server, collections });
    await first.sync.sync();
    first.sync.close();
    const again = await open({ server, name: first.name, collections });
    await again.sync.sync();
    expect(again.requests[0]).toMatch(/since=1&epoch=e1/);
  });

  it("keeps the device copy bounded, dropping the sets fetched longest ago", async () => {
    const server = createDemoServer();
    for (const id of [N1, N2, N3]) await elsewhere(server, "notes.create", { id, title: id });
    const c = await open({
      server,
      collections: { note: collection({ mode: "on_demand", max: 2 }) },
      slowDisk: 100, // a read by id is loaded once its row lands, two writes before the eviction
    });
    const notes = c.store.collection("note");
    for (const id of [N1, N2, N3]) {
      notes.read({ id });
      await vi.waitFor(() => expect(notes.read({ id }).loaded).toBe(true));
    }
    await c.sync.sync(); // the round that fetched N3 records its set, and evicts, after the row lands

    expect(
      notes
        .read()
        .rows.map((r) => r.id)
        .sort(),
    ).toEqual([N2, N3]);
    expect(notes.read({ id: N1 }).loaded).toBe(false);
  });

  it("still runs a command on a row it does not hold", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "far away" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    await c.sync.sync();
    await c.commands.run("a", "notes.rename", { id: N1, title: "renamed from afar" });
    await c.sync.sync();
    expect(c.outbox.all()).toEqual([]);
    const notes = c.store.collection("note");
    notes.read({ id: N1 });
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));
    expect(titles(notes.read({ id: N1 }).rows)).toEqual(["renamed from afar"]);
  });
});

describe("review round: resets, refused keys and the bound", () => {
  /** The demo server, paging pulls one entry at a time. */
  const paged = (server: Server): Server => ({
    ...server,
    handle(req: Request) {
      const url = new URL(req.url);
      if (url.pathname === "/pull") url.searchParams.set("limit", "1");
      return server.handle(new Request(url, req));
    },
  });

  it("reports a kind not loaded while an epoch reset is still bootstrapping it", async () => {
    const server = createDemoServer();
    for (const id of [N1, N2, N3]) await elsewhere(server, "notes.create", { id, title: id });
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const c = await open({
      server: paged(server),
      collections: { note: collection() },
      hold: { match: /since=1&epoch=e2/, until },
    });
    await c.sync.sync();
    const notes = c.store.collection("note");
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));

    server.bumpEpoch("a");
    const syncing = c.sync.sync();
    await vi.waitFor(() => expect(c.requests.at(-1)).toMatch(/since=1&epoch=e2/));
    expect(notes.read().loaded).toBe(false); // one row of three is back: not the set
    release();
    await syncing;
    expect(notes.read().loaded).toBe(true);
    expect(notes.read().rows).toHaveLength(3);
  });

  it("drops only the key the server refuses, and fetches the rest of its batch", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "wanted" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const notes = c.store.collection("note");
    notes.read({ id: "not-a-uuid" });
    notes.read({ id: N1 });
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));
    expect(titles(notes.read({ id: N1 }).rows)).toEqual(["wanted"]);
    expect(notes.read({ id: "not-a-uuid" }).loaded).toBe(false);
  });

  it("stops following a row a pending command's set pushed out of the bound", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "far away" });
    const c = await open({
      server,
      collections: { note: collection({ mode: "on_demand", max: 1 }) },
    });
    const notes = c.store.collection("note");
    notes.read({ id: N1 });
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));
    // A command makes N2: its row comes back with the pull and takes N1's place.
    await c.commands.run("a", "notes.create", { id: N2, title: "mine" });
    await c.sync.sync();
    expect(notes.read().rows.map((r) => r.id)).toEqual([N2]);

    await elsewhere(server, "notes.rename", { id: N1, title: "changed elsewhere" });
    await c.sync.sync();
    expect(notes.read().rows.map((r) => r.id)).toEqual([N2]);
  });

  it("bounds an on-demand kind without a max: 1000 rows", async () => {
    const storage = await openIndexedDbStorage(freshName());
    opened.push(storage);
    const store = await openLocalStore({
      storage,
      schemaHash: "h1",
      collections: { note: collection({ mode: "on_demand" }) },
    });
    const ids = Array.from({ length: 1001 }, () => crypto.randomUUID());
    await store.write({ put: ids.map((id) => ({ kind: "note", id, version: 1, data: {} })) });
    expect(
      await store.addRecords(
        "note",
        ids.slice(0, 1000).map((id) => ({ id })),
      ),
    ).toEqual([]);
    const evicted = await store.addRecords("note", [{ id: ids[1000]! }]);
    expect(evicted.map((r) => r.id)).toEqual([ids[0]]);
  });
});

describe("second review round: resets, refusals, mode changes and bounds", () => {
  it("drops on-demand rows on an epoch reset: they read not loaded until fetched again", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "wanted" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    const notes = c.store.collection("note");
    notes.read({ id: N1 });
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));

    server.bumpEpoch("a");
    await c.sync.sync();
    expect(notes.read({ id: N1 }).loaded).toBe(false);
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));
    expect(c.requests.filter((r) => r.startsWith("POST /fetch"))).toHaveLength(2);
  });

  it("does not record a key as held when no scope answered it", async () => {
    let readable = true;
    const server = createDemoServer({ canRead: () => readable });
    await elsewhere(server, "notes.create", { id: N1, title: "wanted" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    await c.sync.sync();
    readable = false;
    const notes = c.store.collection("note");
    notes.read({ id: N1 });
    await c.sync.sync();
    await c.sync.sync();
    expect(notes.read({ id: N1 })).toEqual({ loaded: false, rows: [] });
  });

  it("drops rows held under the old mode when a kind's load mode changes", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "open" });
    await elsewhere(server, "notes.create", { id: N2, title: "done", done: true });
    const first = await open({ server, collections: { note: collection() } });
    await first.sync.sync();
    first.sync.close();

    const again = await open({
      server,
      name: first.name,
      collections: { note: collection({ mode: "windowed", windows: ["open"] }) },
    });
    await again.sync.sync();
    const notes = again.store.collection("note");
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["open"]);
  });

  it("keeps a followed on-demand kind within its bound as pulled rows join a set", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "rope" });
    const c = await open({
      server,
      collections: { note: collection({ mode: "on_demand", max: 1 }) },
    });
    const notes = c.store.collection("note");
    const key = { field: "title", value: "rope" };
    notes.read(key);
    await vi.waitFor(() => expect(notes.read(key).loaded).toBe(true));
    await elsewhere(server, "notes.create", { id: N2, title: "rope" });
    await elsewhere(server, "notes.create", { id: N3, title: "rope" });
    await c.sync.sync();
    expect(notes.read().rows.length).toBeLessThanOrEqual(1);
  });

  it("reads a key a windowed kind does not hold as not loaded, not empty", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "open" });
    await elsewhere(server, "notes.create", { id: N2, title: "done", done: true });
    const c = await open({
      server,
      collections: { note: collection({ mode: "windowed", windows: ["open"] }) },
    });
    await c.sync.sync();
    const notes = c.store.collection("note");
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(notes.read({ id: N1 }).loaded).toBe(true);
    expect(notes.read({ id: N2 })).toEqual({ loaded: false, rows: [] });
    expect(notes.read({ field: "title", value: "open" }).loaded).toBe(false);
  });
});

describe("third review round: a reset during a fetch, the SQLite range", () => {
  it("keeps following an on-demand kind when the epoch resets during its fetch", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "before" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    await c.sync.sync();
    // The epoch moves as the fetch arrives, after the client has followed the kind.
    const handle = server.handle;
    let bumped = false;
    server.handle = (req) => {
      if (!bumped && new URL(req.url).pathname === "/fetch") {
        bumped = true;
        server.bumpEpoch("a");
      }
      return handle(req);
    };
    const notes = c.store.collection("note");
    notes.read({ id: N1 });
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));

    await elsewhere(server, "notes.rename", { id: N1, title: "after" });
    await c.sync.sync();
    expect(titles(notes.read({ id: N1 }).rows)).toEqual(["after"]);
  });
});

describe("fourth review round: a window after a join, pending rows on a reset, strict appliers", () => {
  it("drops a row that leaves its window after the streams join at the lower place", async () => {
    const server = twoKinds();
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    // The note is logged after the first group caught up and before the second bootstraps,
    // so the joined cursor sits before it while the client holds it; it is closed before the
    // joined pull reads it.
    const handle = server.handle;
    let step = 0;
    server.handle = async (req) => {
      const query = new URL(req.url).searchParams;
      if (step === 0 && query.has("windows")) {
        step = 1;
        await elsewhere(server, "notes.create", { id: N1, title: "open" });
      } else if (step === 1 && query.get("kinds") === "task" && query.has("windows")) {
        step = 2;
        await elsewhere(server, "notes.set_done", { id: N1, done: true });
      }
      return handle(req);
    };
    const c = await open({
      server,
      collections: {
        task: collection({ priority: 0 }),
        note: collection({ mode: "windowed", windows: ["open"], priority: 1 }),
      },
    });
    await c.sync.sync();
    await c.sync.sync();
    expect(step).toBe(2);
    const notes = c.store.collection("note");
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual([]);
  });

  it("keeps a pending command's on-demand row on a reset, and keeps following its kind", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: N1, title: "fetched" });
    const c = await open({ server, collections: { note: collection({ mode: "on_demand" }) } });
    const notes = c.store.collection("note");
    notes.read({ id: N1 });
    await vi.waitFor(() => expect(notes.read({ id: N1 }).loaded).toBe(true));

    await c.commands.run("a", "notes.create", { id: N2, title: "mine" });
    server.bumpEpoch("a");
    await c.sync.sync();
    expect(c.outbox.all()).toEqual([]);
    // Read without a key: what is held, and no fetch.
    expect(titles(notes.read().rows)).toEqual(["mine"]);

    await elsewhere(server, "notes.rename", { id: N2, title: "mine, renamed" });
    await c.sync.sync();
    expect(titles(notes.read().rows)).toEqual(["mine, renamed"]);
    expect(c.requests.filter((r) => r.startsWith("POST /fetch"))).toHaveLength(1);
  });

  it("still rejects an applier that throws on a missing row once its kind has loaded", async () => {
    const storage = await openIndexedDbStorage(freshName());
    opened.push(storage);
    const store = await openLocalStore({
      storage,
      schemaHash: "h1",
      collections: { note: collection() },
    });
    const outbox = await openOutbox(storage);
    const commands = openCommands({ store, outbox, appliers });
    await expect(commands.run("a", "notes.rename", { id: N1, title: "nowhere" })).rejects.toThrow(
      "No such note.",
    );
    expect(outbox.all()).toEqual([]);
  });
});

describe("a schema hash per kind", () => {
  const pulls = (requests: string[]) => requests.filter((r) => r.startsWith("GET /pull"));

  it("clears and pulls again only the kind whose hash changed, keeping the outbox", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "note" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const collections = { note: collection(), task: collection() };
    const first = await open({ server, collections, schemaHash: { note: "1", task: "1" } });
    await first.sync.sync();
    // A command still pending when the app updates.
    await first.commands.run("a", "notes.rename", { id: N1, title: "renamed" });
    first.sync.close();

    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const again = await open({
      server,
      name: first.name,
      collections,
      schemaHash: { note: "2", task: "1" },
      hold: { match: /kinds=note/, until },
    });
    expect(again.outbox.all()).toHaveLength(1);
    const notes = again.store.collection("note");
    const tasks = again.store.collection("task");
    const syncing = again.sync.sync();
    await vi.waitFor(() => expect(tasks.read().loaded).toBe(true));
    expect(titles(tasks.read().rows)).toEqual(["task"]);
    // The reloading kind is not loaded, never empty; its pending command waits for its rows.
    expect(notes.read().loaded).toBe(false);
    expect(again.outbox.all()).toHaveLength(1);
    release();
    await syncing;
    expect(notes.read().loaded).toBe(true);
    expect(titles(notes.read().rows)).toEqual(["renamed"]);
    expect(again.outbox.all()).toEqual([]);
    // Only note started from 0; task was never asked for again.
    expect(pulls(again.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=a&kinds=note",
    ]);
    expect(again.requests.some((r) => r.includes("task"))).toBe(false);
    // Caught up, the streams join into one whole pull.
    const before = again.requests.length;
    await again.sync.sync();
    expect(pulls(again.requests.slice(before))).toEqual([expect.stringMatching(/since=/)]);
    expect(again.requests.slice(before).some((r) => r.includes("kinds="))).toBe(false);
  });

  it("reloads one kind alone when kinds load in priority groups", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "note" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const collections = { note: collection({ priority: 0 }), task: collection({ priority: 1 }) };
    const first = await open({ server, collections, schemaHash: { note: "1", task: "1" } });
    await first.sync.sync();
    first.sync.close();

    const again = await open({
      server,
      name: first.name,
      collections,
      schemaHash: { note: "1", task: "2" },
    });
    await again.sync.sync();
    expect(pulls(again.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=a&kinds=task",
    ]);
    const tasks = again.store.collection("task");
    await vi.waitFor(() => expect(tasks.read().loaded).toBe(true));
    expect(titles(tasks.read().rows)).toEqual(["task"]);
    await again.store.load("note");
    expect(again.store.collection("note").read().loaded).toBe(true);
    expect(titles(again.store.collection("note").read().rows)).toEqual(["note"]);
  });

  it("bootstraps an added kind alone and drops a removed kind's rows", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "note" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const first = await open({
      server,
      collections: { note: collection() },
      schemaHash: { note: "1" },
    });
    await first.sync.sync();
    first.sync.close();

    const collections = { note: collection(), task: collection() };
    const added = await open({
      server,
      name: first.name,
      collections,
      schemaHash: { note: "1", task: "1" },
    });
    await added.sync.sync();
    expect(pulls(added.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=a&kinds=task",
    ]);
    await vi.waitFor(() => expect(added.store.collection("task").read().loaded).toBe(true));
    expect(titles(added.store.collection("task").read().rows)).toEqual(["task"]);
    added.sync.close();

    const removed = await open({
      server,
      name: first.name,
      collections: { note: collection() },
      schemaHash: { note: "1" },
    });
    const task = removed.store.collection("task");
    task.all();
    await removed.store.load("task");
    expect(task.all()).toEqual([]);
    expect(titles(removed.store.collection("note").all())).toEqual([]);
    await removed.store.load("note");
    expect(titles(removed.store.collection("note").all())).toEqual(["note"]);
  });

  it("pulls again a kind dropped from the hashes that the app still defines", async () => {
    const server = twoKinds();
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const collections = { note: collection(), task: collection() };
    const first = await open({ server, collections, schemaHash: { note: "1", task: "1" } });
    await first.sync.sync();
    first.sync.close();

    const again = await open({ server, name: first.name, collections, schemaHash: { note: "1" } });
    const tasks = again.store.collection("task");
    expect(tasks.read().loaded).toBe(false);
    await again.sync.sync();
    expect(pulls(again.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=a&kinds=task",
    ]);
    await vi.waitFor(() => expect(tasks.read().loaded).toBe(true));
    expect(titles(tasks.read().rows)).toEqual(["task"]);
  });

  it("finishes a reload cut short once reopened", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "note" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const collections = { note: collection(), task: collection() };
    const first = await open({ server, collections, schemaHash: { note: "1", task: "1" } });
    await first.sync.sync();
    first.sync.close();

    const cut = await open({
      server,
      name: first.name,
      collections,
      schemaHash: { note: "2", task: "1" },
      hold: { match: /kinds=note/, until: new Promise(() => {}) },
    });
    void cut.sync.sync();
    await vi.waitFor(() => expect(cut.requests).toContain("GET /pull?scope=a&kinds=note"));
    cut.sync.close();

    const again = await open({
      server,
      name: first.name,
      collections,
      schemaHash: { note: "2", task: "1" },
    });
    const notes = again.store.collection("note");
    expect(notes.read().loaded).toBe(false);
    await again.sync.sync();
    expect(pulls(again.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=a&kinds=note",
    ]);
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["note"]);
  });

  it("pulls again a kind the store cleared though the cursor's hashes still match", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "note" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const collections = { note: collection(), task: collection() };
    const first = await open({ server, collections, schemaHash: { note: "1", task: "1" } });
    await first.sync.sync();
    first.sync.close();
    // A newer app version opens the store alone (no sync, so no cursor under its hashes)...
    const newer = await openIndexedDbStorage(first.name);
    await openLocalStore({ storage: newer, schemaHash: { note: "2", task: "1" }, collections });
    newer.close();

    // ...then the older one reopens: its store clears note again, its cursor still matches.
    const older = await open({
      server,
      name: first.name,
      collections,
      schemaHash: { note: "1", task: "1" },
    });
    const notes = older.store.collection("note");
    expect(notes.read().loaded).toBe(false);
    await older.sync.sync();
    expect(pulls(older.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=a&kinds=note",
    ]);
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["note"]);
  });

  it("holds a reloading kind as not loaded until every scope has pulled it again", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "in a" });
    await elsewhere(server, "notes.create", { id: N2, title: "in b" }, { scope: "b", user: "bob" });
    await elsewhere(server, "tasks.create", { id: T1, title: "task" });
    const collections = { note: collection(), task: collection() };
    const both = { scopes: ["a", "b"], user: "cat", collections };
    const first = await open({ server, ...both, schemaHash: { note: "1", task: "1" } });
    await first.sync.sync();
    first.sync.close();

    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const again = await open({
      server,
      name: first.name,
      ...both,
      schemaHash: { note: "2", task: "1" },
      hold: { match: /scope=b&kinds=note/, until },
    });
    const notes = again.store.collection("note");
    const syncing = again.sync.sync();
    await vi.waitFor(() => expect(again.requests).toContain("GET /pull?scope=b&kinds=note"));
    await vi.waitFor(() => expect(again.requests).toContain("GET /pull?scope=a&kinds=note"));
    // Scope a is back, b is not: the kind still reads not loaded.
    await new Promise((r) => setTimeout(r, 20));
    expect(notes.read().loaded).toBe(false);
    release();
    await syncing;
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["in a", "in b"]);
    expect(
      pulls(again.requests)
        .filter((r) => !r.includes("since="))
        .sort(),
    ).toEqual(["GET /pull?scope=a&kinds=note", "GET /pull?scope=b&kinds=note"]);
  });

  it("pulls a reloaded kind again in a scope that was not open during the reload", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "in a" });
    await elsewhere(server, "notes.create", { id: N2, title: "in b" }, { scope: "b", user: "bob" });
    const collections = { note: collection(), task: collection() };
    const user = { user: "cat", collections };
    const first = await open({
      server,
      ...user,
      scopes: ["a", "b"],
      schemaHash: { note: "1", task: "1" },
    });
    await first.sync.sync();
    first.sync.close();

    // The reload runs with only scope a open; it clears note in b too.
    const onlyA = await open({
      server,
      name: first.name,
      ...user,
      scopes: ["a"],
      schemaHash: { note: "2", task: "1" },
    });
    await onlyA.sync.sync();
    onlyA.sync.close();

    const onlyB = await open({
      server,
      name: first.name,
      ...user,
      scopes: ["b"],
      schemaHash: { note: "2", task: "1" },
    });
    await onlyB.sync.sync();
    expect(pulls(onlyB.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=b&kinds=note",
    ]);
    const notes = onlyB.store.collection("note");
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["in a", "in b"]);
  });

  it("reads a kind not loaded while a scope shut during its reload pulls it again", async () => {
    const server = twoKinds();
    await elsewhere(server, "notes.create", { id: N1, title: "in a" });
    await elsewhere(server, "notes.create", { id: N2, title: "in b" }, { scope: "b", user: "bob" });
    const collections = { note: collection(), task: collection() };
    const user = { user: "cat", collections, scopes: ["a", "b"] };
    const first = await open({ server, ...user, schemaHash: { note: "1", task: "1" } });
    await first.sync.sync();
    first.sync.close();

    // The reload runs with only scope a open; it clears note in b too.
    const onlyA = await open({
      server,
      name: first.name,
      ...user,
      scopes: ["a"],
      schemaHash: { note: "2", task: "1" },
    });
    await onlyA.sync.sync();
    onlyA.sync.close();

    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    // b first: marking note again for b must not restart it in a, which has it.
    const both = await open({
      server,
      name: first.name,
      ...user,
      scopes: ["b", "a"],
      schemaHash: { note: "2", task: "1" },
      hold: { match: /scope=b&kinds=note/, until },
    });
    const notes = both.store.collection("note");
    await both.store.load("note");
    // Scope a's rows are on disk, b's are not: not loaded, never loaded with b's rows missing.
    expect(notes.read().loaded).toBe(false);
    const syncing = both.sync.sync();
    await vi.waitFor(() => expect(both.requests).toContain("GET /pull?scope=b&kinds=note"));
    await new Promise((r) => setTimeout(r, 20));
    expect(notes.read().loaded).toBe(false);
    release();
    await syncing;
    await vi.waitFor(() => expect(notes.read().loaded).toBe(true));
    expect(titles(notes.read().rows)).toEqual(["in a", "in b"]);
    expect(pulls(both.requests).filter((r) => !r.includes("since="))).toEqual([
      "GET /pull?scope=b&kinds=note",
    ]);
  });
});
