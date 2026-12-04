import "fake-indexeddb/auto";

import { PROTOCOL_HEADER, type Row } from "@tideline/protocol";
import { createDemoServer } from "@tideline/protocol/demo";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type Applier,
  openCommands,
  openIndexedDbStorage,
  openLocalStore,
  type LocalStore,
  openOutbox,
  openSync,
  type Network,
} from "./index";
import { retryDelay } from "./sync";

/** Waits until each kind is read from disk: the store reads a kind on first use. */
const loaded = (store: LocalStore, ...kinds: string[]) =>
  Promise.all(
    kinds.map((kind) => vi.waitFor(() => expect(store.collection(kind).read().loaded).toBe(true))),
  );

let dbCount = 0;
const freshName = () => `tideline-sync-${++dbCount}`;
const URL_BASE = "http://tideline.test";

const appliers: Record<string, Applier> = {
  "notes.create": (tx, args) => tx.put("note", args.id as string, { title: args.title }),
  "notes.rename": (tx, args) => {
    const n = tx.get("note", args.id as string);
    if (!n) throw new Error("No such note.");
    tx.put("note", args.id as string, { ...n.data, title: args.title });
  },
  "notes.delete": (tx, args) => tx.delete("note", args.id as string),
};

function fakeNetwork() {
  let on = true;
  const target = new EventTarget();
  const network: Network = {
    online: () => on,
    subscribe(onChange) {
      target.addEventListener("change", onChange);
      return () => target.removeEventListener("change", onChange);
    },
  };
  return {
    network,
    /** `quiet`: no event, as when the browser hasn't noticed yet. */
    set(value: boolean, { quiet = false } = {}) {
      on = value;
      if (!quiet) target.dispatchEvent(new Event("change"));
    },
  };
}

type Server = ReturnType<typeof createDemoServer>;

/** A stream the test drives: frames go out with `send`; `drop` ends it and refuses reconnects
 * until `restore`. */
function fakeStream() {
  let up = true;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const fake = {
    /** Sent as each connection opens, as a server sends each scope's place. */
    opening: "",
    /** Connections the client has cancelled. */
    cancelled: 0,
    respond() {
      if (!up) return new Response(null, { status: 503 });
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          controller = c;
          if (fake.opening) c.enqueue(new TextEncoder().encode(fake.opening));
        },
        cancel: () => void fake.cancelled++,
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
    send(frame: string) {
      controller!.enqueue(new TextEncoder().encode(frame));
    },
    drop() {
      up = false;
      controller!.error(new Error("dropped"));
    },
    restore() {
      up = true;
    },
  };
  return fake;
}
type FakeStream = ReturnType<typeof fakeStream>;
const seqFrame = (scope: string, seq: number, epoch: string) =>
  `event: seq\ndata: ${JSON.stringify({ scope, seq, epoch })}\n\n`;

/** The server as `fetch`, failing like a dropped connection while the network is off.
 * `version`: the protocol header as a client built against that version would send it. */
function wire(
  server: Server,
  net: ReturnType<typeof fakeNetwork>,
  stream?: FakeStream,
  version?: string,
) {
  const requests: string[] = [];
  /** The protocol header each request carried, as the client sent it. */
  const versions: (string | null)[] = [];
  let failures: (Response | Promise<Response>)[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!net.network.online()) throw new TypeError("Failed to fetch");
    const req = new Request(input, init);
    versions.push(req.headers.get(PROTOCOL_HEADER));
    if (version) req.headers.set(PROTOCOL_HEADER, version);
    const { pathname, search } = new URL(req.url);
    const sent = req.method === "POST" ? (await req.clone().json()).commands.length : undefined;
    requests.push(`${req.method} ${pathname}${search}${sent === undefined ? "" : ` (${sent})`}`);
    if (stream && pathname === "/stream") return stream.respond();
    const failure = failures.shift();
    return failure ?? server.handle(req);
  };
  return {
    fetch,
    requests,
    versions,
    failWith: (...responses: (Response | Promise<Response>)[]) => (failures = responses),
  };
}

/** Pushes straight to the server as ann: another client's write. */
async function elsewhere(server: Server, name: string, args: Record<string, unknown>) {
  const res = await server.handle(
    new Request(`${URL_BASE}/push`, {
      method: "POST",
      headers: { authorization: "Bearer ann", "content-type": "application/json" },
      body: JSON.stringify({ scope: "a", commands: [{ id: crypto.randomUUID(), name, args }] }),
    }),
  );
  const { results } = (await res.json()) as { results: { status: string }[] };
  expect(results[0]!.status).toBe("accepted");
}

/** Everything in scope a, as a fresh bootstrap sees it. */
async function serverRows(server: Server) {
  const res = await server.handle(
    new Request(`${URL_BASE}/pull?scope=a&limit=2000`, {
      headers: { authorization: "Bearer ann" },
    }),
  );
  return byId(((await res.json()) as { rows: Row[] }).rows);
}

const byId = (rows: readonly Row[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));

const opened: { close(): void }[] = [];
afterEach(() => {
  for (const o of opened.splice(0)) o.close();
  vi.useRealTimers();
});

async function open({
  server = createDemoServer(),
  net = fakeNetwork(),
  name = freshName(),
  token = "ann",
  live = false,
  stream,
  version,
}: {
  server?: Server;
  net?: ReturnType<typeof fakeNetwork>;
  name?: string;
  token?: string;
  live?: boolean;
  stream?: FakeStream;
  version?: string;
} = {}) {
  const storage = await openIndexedDbStorage(name);
  const store = await openLocalStore({ storage, schemaHash: "h1" });
  await loaded(store, "note");
  const outbox = await openOutbox(storage);
  const commands = openCommands({ store, outbox, appliers });
  const w = wire(server, net, stream, version);
  const sync = await openSync({
    url: URL_BASE,
    scopes: ["a"],
    live,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    storage,
    store,
    outbox,
    commands,
    fetch: w.fetch,
    network: net.network,
  });
  opened.push(sync, storage);
  return {
    server,
    net,
    name,
    storage,
    store,
    outbox,
    commands,
    sync,
    notes: store.collection("note"),
    ...w,
  };
}

describe("sync loop", () => {
  it("goes offline, queues three commands, reconnects and ends equal to the server", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    const c = await open({ server });
    await c.sync.sync(); // bootstrap
    expect(c.notes.all().map((r) => r.data.title)).toEqual(["Buy rope"]);

    c.net.set(false);
    await c.commands.run("a", "notes.create", { id: "n2", title: "Fix the gate" });
    await c.commands.run("a", "notes.rename", { id: "n1", title: "Buy more rope" });
    await c.commands.run("a", "notes.create", { id: "n3", title: "Paint the shed" });
    await elsewhere(server, "notes.create", { id: "n4", title: "Made elsewhere" });
    const before = c.requests.length;
    await c.sync.sync();
    expect(c.requests.length).toBe(before); // offline: nothing sent
    expect(c.outbox.all().map((e) => e.state)).toEqual(["queued", "queued", "queued"]);

    c.net.set(true); // reconnecting syncs by itself
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]));
    expect(byId(c.notes.all())).toEqual(await serverRows(server));
    expect(byId(c.notes.all()).map((r) => r.data.title)).toEqual([
      "Buy more rope",
      "Fix the gate",
      "Paint the shed",
      "Made elsewhere",
    ]);
  });

  it("pushes a burst of commands by itself, in one push, with no sync() call", async () => {
    const c = await open();
    await c.sync.sync();
    const before = c.requests.length;
    for (const id of ["n1", "n2", "n3"])
      void c.commands.run("a", "notes.create", { id, title: id });
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]));
    expect(c.requests.slice(before).filter((r) => r.startsWith("POST"))).toEqual([
      "POST /push (3)",
    ]);
    expect(byId(c.notes.all())).toEqual(await serverRows(c.server));
  });

  it("waits for a pending failure backoff before pushing a new command", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0); // first retry at exactly 1s
    const net = fakeNetwork();
    net.set(false);
    const c = await open({ net, live: false });
    c.failWith(Response.json({ error: { code: "internal_error", message: "x" } }, { status: 500 }));
    net.set(true, { quiet: true });
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "internal_error" });
    const before = c.requests.length;

    await c.commands.run("a", "notes.create", { id: "n1", title: "n1" });
    await vi.advanceTimersByTimeAsync(900);
    // A round runs on IndexedDB's own (real) timers: give one the time it would take to send.
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(c.requests.length).toBe(before); // still backing off: no push

    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]));
    expect(c.requests.slice(before)).toContain("POST /push (1)");
  });

  it("waits for the backoff of a round that fails after a command is queued", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0); // first retry at exactly 1s
    const c = await open();
    await c.sync.sync();
    let fail!: () => void;
    c.failWith(
      new Promise<Response>(
        (resolve) =>
          (fail = () =>
            resolve(
              Response.json({ error: { code: "internal_error", message: "x" } }, { status: 500 }),
            )),
      ),
    );
    const round = c.sync.sync();
    await vi.waitFor(() => expect(c.requests.at(-1)).toMatch(/^GET \/pull/)); // in flight
    const before = c.requests.length;

    await c.commands.run("a", "notes.create", { id: "n1", title: "n1" });
    await vi.advanceTimersByTimeAsync(100); // the push debounce runs out mid-round
    fail();
    await expect(round).rejects.toMatchObject({ code: "internal_error" });
    await vi.advanceTimersByTimeAsync(900);
    // A round runs on IndexedDB's own (real) timers: give one the time it would take to send.
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(c.requests.length).toBe(before); // still backing off: no push

    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]));
    expect(c.requests.slice(before)).toContain("POST /push (1)");
  });

  it("holds a stream poke during a failing round until the backoff runs out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0); // first retry at exactly 1s
    const stream = fakeStream();
    const c = await open({ live: true, stream });
    await c.sync.sync();
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    let fail!: () => void;
    c.failWith(
      new Promise<Response>(
        (resolve) =>
          (fail = () =>
            resolve(
              Response.json({ error: { code: "internal_error", message: "x" } }, { status: 500 }),
            )),
      ),
    );
    const round = c.sync.sync();
    await vi.waitFor(() => expect(c.requests.at(-1)).toMatch(/^GET \/pull/)); // in flight
    const pushes = () => c.requests.filter((r) => r.startsWith("POST /push"));

    await c.commands.run("a", "notes.create", { id: "n1", title: "n1" });
    stream.send(seqFrame("a", 99, "e1")); // a poke past its place, mid-round
    fail();
    await expect(round).rejects.toMatchObject({ code: "internal_error" });
    await vi.advanceTimersByTimeAsync(900);
    // A round runs on IndexedDB's own (real) timers: give one the time it would take to send.
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(pushes()).toEqual([]); // still backing off: no push

    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]));
    expect(pushes()).toEqual(["POST /push (1)"]);
  });

  it("holds a background push that lands behind a queued sync until its backoff runs out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const c = await open();
    await c.sync.sync();
    let fail!: () => void;
    const error = Response.json(
      { error: { code: "internal_error", message: "x" } },
      { status: 500 },
    );
    c.failWith(new Promise<Response>((resolve) => (fail = () => resolve(error.clone()))), error);
    const first = c.sync.sync();
    await vi.waitFor(() => expect(c.requests.at(-1)).toMatch(/^GET \/pull/)); // in flight
    const queued = c.sync.sync(); // runs the round after this one
    const pushes = () => c.requests.filter((r) => r.startsWith("POST /push"));

    await c.commands.run("a", "notes.create", { id: "n1", title: "n1" });
    await vi.advanceTimersByTimeAsync(100); // the push debounce runs out mid-round
    fail();
    await expect(first).rejects.toMatchObject({ code: "internal_error" });
    await expect(queued).rejects.toMatchObject({ code: "internal_error" }); // its push failed
    const before = pushes().length;
    await vi.advanceTimersByTimeAsync(900);
    // A round runs on IndexedDB's own (real) timers: give one the time it would take to send.
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(pushes().length).toBe(before); // the queued round's backoff still holds

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]));
    expect(pushes().slice(before)).toEqual(["POST /push (1)"]);
  });

  it("keeps its place across a reload and pulls only what changed since", async () => {
    const server = createDemoServer();
    const name = freshName();
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    const first = await open({ server, name });
    await first.sync.sync();
    first.sync.close();
    first.storage.close();

    await elsewhere(server, "notes.create", { id: "n2", title: "Fix the gate" });
    const second = await open({ server, name });
    await second.sync.sync();
    expect(second.requests).toContain("GET /pull?scope=a&since=1&epoch=e1");
    expect(byId(second.notes.all())).toEqual(await serverRows(server));
  });

  it("drops its copy on an epoch reset and re-applies its pending commands", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    const before = server.snapshot("a");
    await elsewhere(server, "notes.create", { id: "n2", title: "Gone after the restore" });
    const c = await open({ server });
    await c.sync.sync();
    expect(c.notes.all()).toHaveLength(2);

    server.restore("a", before);
    c.net.set(false);
    await c.commands.run("a", "notes.create", { id: "n3", title: "Paint the shed" });
    c.net.set(true);
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]));
    expect(byId(c.notes.all()).map((r) => r.data.title)).toEqual(["Buy rope", "Paint the shed"]);
    expect(byId(c.notes.all())).toEqual(await serverRows(server));
  });

  it("backs off and retries after a server error", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    const net = fakeNetwork();
    net.set(false); // so opening doesn't sync before the failure is set
    const c = await open({ server, net });
    c.failWith(Response.json({ error: { code: "internal_error", message: "x" } }, { status: 500 }));
    net.set(true);
    await vi.waitFor(() => expect(c.notes.all()).toHaveLength(1), { timeout: 3000 });
    expect(c.requests).toEqual(["GET /pull?scope=a", "GET /pull?scope=a"]);
  });

  it("waits longer after each failure, up to 30 seconds, with jitter", () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const full = Math.min(30_000, 1000 * 2 ** attempt);
      for (let i = 0; i < 20; i++) {
        const delay = retryDelay(attempt);
        expect(delay).toBeGreaterThanOrEqual(full / 2);
        expect(delay).toBeLessThanOrEqual(full);
      }
    }
  });

  it("stops syncing when the server says sign in again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const net = fakeNetwork();
    net.set(false);
    const c = await open({ net, token: "" });
    net.set(true, { quiet: true });
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "unauthenticated" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(c.requests).toEqual(["GET /pull?scope=a"]);
  });

  it("sends the protocol version on pull, push and stream", async () => {
    const c = await open({ live: true, stream: fakeStream() });
    await c.commands.run("a", "notes.create", { id: "n1", title: "Buy rope" });
    await c.sync.sync();
    const routes = new Set(c.requests.map((r) => r.split("?")[0]!.split(" (")[0]));
    expect(routes).toEqual(new Set(["GET /pull", "POST /push", "GET /stream"]));
    expect(new Set(c.versions)).toEqual(new Set(["1"]));
  });

  it("stops syncing when the server speaks another protocol version", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    // A client built against version 2, pointed at this version 1 server.
    const c = await open({ live: true, version: "2" });
    const mismatch = { code: "protocol_mismatch", status: 426, supported: [1] };
    await vi.waitFor(() => expect(c.sync.status().error).toMatchObject(mismatch));
    expect(c.requests).toContain("GET /pull?scope=a");
    const seen = c.requests.length;
    await c.commands.run("a", "notes.create", { id: "n1", title: "Buy rope" });
    c.net.set(false);
    c.net.set(true);
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(c.sync.sync()).rejects.toMatchObject(mismatch);
    expect(c.requests.length).toBe(seen);
    expect(c.sync.status().protocolMismatch).toEqual({ supported: [1] });
  });

  it("retries a protocol_mismatch body that comes without a 426", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const c = await open();
    const error = { code: "protocol_mismatch", message: "No.", supported: [1] };
    c.failWith(Response.json({ error }, { status: 500 }));
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "protocol_mismatch", status: 500 });
    expect(c.sync.status().protocolMismatch).toBeUndefined();
    const seen = c.requests.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(c.sync.status().error).toBeUndefined());
    expect(c.requests.length).toBeGreaterThan(seen);
  });

  it("retries a 426 without the protocol_mismatch body, as a proxy may send it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0);
    const c = await open();
    c.failWith(new Response("Upgrade Required", { status: 426 }));
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "internal_error", status: 426 });
    expect(c.sync.status().protocolMismatch).toBeUndefined();
    const seen = c.requests.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(c.sync.status().error).toBeUndefined());
    expect(c.requests.length).toBeGreaterThan(seen);
  });

  it("reads a 401 without the error body, as a login page sends it, as sign in again", async () => {
    const net = fakeNetwork();
    net.set(false);
    const c = await open({ net });
    c.failWith(new Response("<html>Sign in</html>", { status: 401 }));
    net.set(true, { quiet: true });
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "unauthenticated" });
  });

  it("keeps syncing the other scopes while one fails", async () => {
    const server = createDemoServer({ canRead: () => true, canWrite: () => true });
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    const net = fakeNetwork();
    net.set(false);
    const storage = await openIndexedDbStorage(freshName());
    const store = await openLocalStore({ storage, schemaHash: "h1" });
    const outbox = await openOutbox(storage);
    const commands = openCommands({ store, outbox, appliers });
    const w = wire(server, net);
    const sync = await openSync({
      url: URL_BASE,
      scopes: ["broken", "a"],
      headers: { authorization: "Bearer ann" },
      ...{ storage, store, outbox, commands, fetch: w.fetch, network: net.network, live: false },
    });
    opened.push(sync, storage);
    w.failWith(Response.json({ error: { code: "internal_error", message: "x" } }, { status: 500 }));
    net.set(true, { quiet: true });
    await expect(sync.sync()).rejects.toMatchObject({ code: "internal_error" });
    await loaded(store, "note");
    expect(
      store
        .collection("note")
        .all()
        .map((r) => r.data.title),
    ).toEqual(["Buy rope"]);
  });

  it("drops a scope it may no longer read and rejects its pending commands", async () => {
    let readable = true;
    const server = createDemoServer({ canRead: () => readable });
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    const c = await open({ server });
    await c.sync.sync();
    c.net.set(false);
    await c.commands.run("a", "notes.create", { id: "n2", title: "Fix the gate" });
    readable = false;
    c.net.set(true);
    await vi.waitFor(() =>
      expect(c.outbox.all().map((e) => [e.state, e.code])).toEqual([
        ["rejected", "scope_forbidden"],
      ]),
    );
    expect(c.notes.all()).toEqual([]);
    const sent = c.requests.length;
    await c.sync.sync();
    expect(c.requests.length).toBe(sent); // the scope is no longer synced
  });

  it("rejects a push the server refuses as malformed and a command too large to send", async () => {
    const c = await open();
    await c.sync.sync();
    c.net.set(false);
    c.failWith(
      Response.json({ error: { code: "invalid_request", message: "x" } }, { status: 400 }),
    );
    await c.commands.run("a", "notes.create", { id: "n0", title: "Refused" });
    await c.commands.run("a", "notes.create", { id: "n1", title: "x".repeat(1024 * 1024) });
    await c.commands.run("a", "notes.create", { id: "n2", title: "Fix the gate" });
    c.net.set(true);
    await vi.waitFor(() =>
      expect(c.outbox.all().map((e) => [e.state, e.code])).toEqual([
        ["rejected", "invalid_request"],
        ["rejected", "command_too_large"],
        // A 400 rejects the whole push it was in.
        ["rejected", "invalid_request"],
      ]),
    );
    expect(c.notes.all()).toEqual([]);
    expect(c.requests.filter((r) => r.startsWith("POST"))).toHaveLength(1);
  });

  it("rejects a push answered by a 400 without the error body", async () => {
    const c = await open();
    await c.sync.sync();
    c.net.set(false);
    c.failWith(new Response("<html>Bad request</html>", { status: 400 }));
    await c.commands.run("a", "notes.create", { id: "n1", title: "Refused" });
    c.net.set(true);
    await vi.waitFor(() =>
      expect(c.outbox.all().map((e) => [e.state, e.code])).toEqual([
        ["rejected", "invalid_request"],
      ]),
    );
  });

  it("does not retry a pull the server refuses as malformed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const net = fakeNetwork();
    net.set(false);
    const c = await open({ net });
    c.failWith(new Response("<html>Bad request</html>", { status: 400 }));
    net.set(true, { quiet: true });
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "invalid_request" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(c.requests).toEqual(["GET /pull?scope=a"]);
  });

  it("still backs off when a 400 in one scope comes before a server error in another", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const server = createDemoServer({ canRead: () => true, canWrite: () => true });
    const net = fakeNetwork();
    net.set(false);
    const storage = await openIndexedDbStorage(freshName());
    const store = await openLocalStore({ storage, schemaHash: "h1" });
    const outbox = await openOutbox(storage);
    const commands = openCommands({ store, outbox, appliers });
    const w = wire(server, net);
    const sync = await openSync({
      url: URL_BASE,
      scopes: ["bad", "a"],
      headers: { authorization: "Bearer ann" },
      ...{ storage, store, outbox, commands, fetch: w.fetch, network: net.network, live: false },
    });
    opened.push(sync, storage);
    w.failWith(
      new Response("<html>Bad request</html>", { status: 400 }),
      Response.json({ error: { code: "internal_error", message: "x" } }, { status: 500 }),
    );
    net.set(true, { quiet: true });
    await expect(sync.sync()).rejects.toMatchObject({ code: "internal_error" });
    await vi.advanceTimersByTimeAsync(1000); // the longest first retry
    await vi.waitFor(() =>
      expect(w.requests).toEqual([
        "GET /pull?scope=bad",
        "GET /pull?scope=a",
        "GET /pull?scope=bad",
        "GET /pull?scope=a",
      ]),
    );
  });

  it("pushes at most 200 commands at a time and halves a batch the server finds too large", async () => {
    const c = await open();
    await c.sync.sync();
    c.net.set(false);
    for (let i = 0; i < 201; i++)
      await c.commands.run("a", "notes.create", { id: `n${i}`, title: `Note ${i}` });
    c.failWith(
      Response.json({ error: { code: "batch_too_large", message: "x" } }, { status: 413 }),
    );
    const before = c.requests.length;
    c.net.set(true);
    await vi.waitFor(() => expect(c.outbox.all()).toEqual([]), { timeout: 10_000 });
    expect(c.requests.slice(before).filter((r) => r.startsWith("POST"))).toEqual([
      "POST /push (200)", // answered 413
      "POST /push (100)",
      "POST /push (100)",
      "POST /push (1)",
    ]);
    expect(byId(c.notes.all())).toEqual(await serverRows(c.server));
  }, 20_000);
});

describe("status", () => {
  it("reports online, the pending count and the last error, calling back on each change", async () => {
    const c = await open();
    await c.sync.sync();
    let calls = 0;
    c.sync.subscribe(() => calls++);
    expect(c.sync.status()).toEqual({ online: true, pending: 0, error: undefined });

    c.net.set(false);
    expect(c.sync.status()).toEqual({ online: false, pending: 0, error: undefined });
    await c.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "x" });
    expect(c.sync.status()).toEqual({ online: false, pending: 1, error: undefined });
    expect(c.sync.status()).toBe(c.sync.status()); // stable between changes, for useSyncExternalStore
    expect(calls).toBe(2);

    c.failWith(new Response(null, { status: 500 }));
    c.net.set(true, { quiet: true });
    await expect(c.sync.sync()).rejects.toThrow();
    expect(c.sync.status()).toMatchObject({ pending: 1, error: { code: "internal_error" } });

    await c.sync.sync();
    expect(c.sync.status()).toEqual({ online: true, pending: 0, error: undefined });
  });
});

describe("live stream", () => {
  it("brings a change made by client A to client B without B polling", async () => {
    // Polling runs on setInterval: frozen, so only the stream can tell B.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = createDemoServer();
    const a = await open({ server, live: true });
    const b = await open({ server, live: true });
    await vi.waitFor(() => expect(b.requests).toContain("GET /stream?scope=a"));
    await vi.waitFor(() => expect(b.requests).toContain("GET /pull?scope=a"));

    await a.commands.run("a", "notes.create", { id: "n1", title: "Made on A" });
    await a.sync.sync();
    await vi.waitFor(() => expect(b.notes.all().map((r) => r.data.title)).toEqual(["Made on A"]));
    expect(b.requests.filter((r) => r.startsWith("GET /stream"))).toHaveLength(1);
    expect(byId(b.notes.all())).toEqual(await serverRows(server));
  });

  it("pulls only when an event is past its own seq or names another epoch", async () => {
    const server = createDemoServer();
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    const stream = fakeStream();
    const c = await open({ server, live: true, stream });
    await vi.waitFor(() => expect(c.notes.all()).toHaveLength(1));
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    const pulls = () => c.requests.filter((r) => r.startsWith("GET /pull"));
    const settled = () => new Promise((r) => setTimeout(r, 50));

    stream.send(": ping\n\n");
    stream.send(seqFrame("a", 1, "e1")); // already there
    stream.send(seqFrame("other", 9, "e1")); // not a scope it syncs
    stream.send("event: seq\ndata: {not json\n\n"); // dropped, not fatal
    await settled();
    expect(pulls()).toEqual(["GET /pull?scope=a"]);

    await elsewhere(server, "notes.create", { id: "n2", title: "Fix the gate" });
    stream.send(seqFrame("a", 2, "e1"));
    await vi.waitFor(() => expect(c.notes.all()).toHaveLength(2));
    expect(pulls()).toEqual(["GET /pull?scope=a", "GET /pull?scope=a&since=1&epoch=e1"]);

    stream.send(seqFrame("a", 2, "e2"));
    await vi.waitFor(() => expect(pulls()).toHaveLength(3));
  });

  it("polls every 30 seconds while the stream is down and stops once it is back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const stream = fakeStream();
    const c = await open({ live: true, stream });
    await vi.waitFor(() =>
      expect([...c.requests].sort()).toEqual(["GET /pull?scope=a", "GET /stream?scope=a"]),
    );
    const count = (prefix: string) => c.requests.filter((r) => r.startsWith(prefix)).length;

    // A round finishes on IndexedDB's own (real) timers, so wait for each pull to land.
    const after = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((r) => setImmediate(r));
    };
    stream.drop();
    await after(29_000);
    expect(count("GET /pull")).toBe(1);
    expect(count("GET /stream")).toBeGreaterThan(2); // retried with backoff
    await after(1_000);
    await vi.waitFor(() => expect(count("GET /pull")).toBe(2));
    await after(30_000);
    await vi.waitFor(() => expect(count("GET /pull")).toBe(3));

    stream.opening = seqFrame("a", 0, "e1");
    stream.restore();
    await after(30_000); // the longest backoff
    const streams = count("GET /stream");
    const pulls = count("GET /pull");
    for (let i = 0; i < 4; i++) {
      stream.send(": ping\n\n");
      await after(30_000);
    }
    expect(count("GET /stream")).toBe(streams);
    expect(count("GET /pull")).toBe(pulls);
  });

  it("counts a stream that opens and ends at once as down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const stream = fakeStream();
    stream.respond = () => new Response("", { headers: { "content-type": "text/event-stream" } });
    const c = await open({ live: true, stream });
    await vi.waitFor(() => expect(c.requests).toContain("GET /pull?scope=a"));
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      await new Promise((r) => setImmediate(r));
    }
    await vi.waitFor(() =>
      expect(c.requests.filter((r) => r.startsWith("GET /pull")).length).toBe(2),
    );
  });

  it("reconnects when the stream goes silent, not even a ping, for 45 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const stream = fakeStream();
    stream.opening = seqFrame("a", 0, "e1");
    const c = await open({ live: true, stream });
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    const streams = () => c.requests.filter((r) => r.startsWith("GET /stream")).length;
    await vi.advanceTimersByTimeAsync(44_000);
    expect(streams()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000); // past 45s, plus the first retry
    await vi.waitFor(() => expect(streams()).toBe(2));
  });

  it("reads an event whose CRLF line ending is split across chunks", async () => {
    const server = createDemoServer();
    const stream = fakeStream();
    const c = await open({ server, live: true, stream });
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    await vi.waitFor(() => expect(c.requests).toContain("GET /pull?scope=a"));
    await elsewhere(server, "notes.create", { id: "n1", title: "Buy rope" });
    stream.send("event: seq\r");
    stream.send(`\ndata: ${JSON.stringify({ scope: "a", seq: 1, epoch: "e1" })}\r\n\r\n`);
    await vi.waitFor(() => expect(c.notes.all()).toHaveLength(1));
  });

  it("closes the stream when the loop closes", async () => {
    const stream = fakeStream();
    const cancelled = vi.fn();
    const respond = stream.respond;
    stream.respond = () => {
      const res = respond();
      const reader = res.body!.getReader();
      const body = new ReadableStream<Uint8Array>({
        pull: async (ctl) => {
          const { done, value } = await reader.read();
          if (done) ctl.close();
          else ctl.enqueue(value);
        },
        cancel: cancelled,
      });
      return new Response(body, { headers: res.headers });
    };
    const c = await open({ live: true, stream });
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    c.sync.close();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled());
  });

  it("backs off a stream that sends its opening events and ends, as a proxy cutoff does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const stream = fakeStream();
    stream.respond = () =>
      new Response(seqFrame("a", 0, "e1"), { headers: { "content-type": "text/event-stream" } });
    const c = await open({ live: true, stream });
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    for (let i = 0; i < 60; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise((r) => setImmediate(r));
    }
    // 1s doubling to 30s, at most half off: no more than 7 connects in a minute.
    expect(c.requests.filter((r) => r.startsWith("GET /stream")).length).toBeLessThanOrEqual(7);
  });

  it("closes the stream when the server says sign in again", async () => {
    const stream = fakeStream();
    const c = await open({ live: true, stream, token: "" });
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "unauthenticated" });
    await vi.waitFor(() => expect(stream.cancelled).toBe(1));
  });

  it("stops polling when the server says sign in again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const stream = fakeStream();
    stream.restore = () => {};
    stream.respond = () => new Response(null, { status: 503 });
    const c = await open({ live: true, stream, token: "" });
    await vi.waitFor(() => expect(c.requests).toContain("GET /stream?scope=a"));
    await expect(c.sync.sync()).rejects.toMatchObject({ code: "unauthenticated" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
