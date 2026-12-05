// On-demand loading through the client (#54): reads of sets the device lacks are batched into
// one fetch, an ask already held or in flight sends nothing, and prefetch starts a load early.
import { createDemoServer } from "@tideline/protocol/demo";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { collection, openClient, type Client } from "./index";
import { drivers } from "./test-fixture/drivers";

const collections = { note: collection<{ title: string }>({ mode: "on_demand" }) };
const sqlite = drivers.find((d) => d.name === "SQLite")!;
const URL_BASE = "http://tideline.test";
const id = (n: number) => `0193a5e2-0000-7000-8000-${String(n).padStart(12, "0")}`;

let dbCount = 0;
const opened: Client[] = [];
beforeEach(() => {
  // One process, as on a phone: no Web Locks or BroadcastChannel needed.
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("BroadcastChannel", undefined);
});
afterEach(() => {
  for (const c of opened.splice(0)) c.close();
  vi.unstubAllGlobals();
});

/** A client whose fetch requests are logged with their keys; `fail` answers them 500, `failPull` its pulls. */
async function open({
  fail = (): boolean => false,
  failPull = (): boolean => false,
  lead = true,
  batchMs = 50,
} = {}) {
  const server = createDemoServer();
  for (let n = 1; n <= 25; n++)
    await server.handle(
      new Request(`${URL_BASE}/push`, {
        method: "POST",
        headers: { authorization: "Bearer ann", "content-type": "application/json" },
        body: JSON.stringify({
          scope: "a",
          commands: [
            { id: crypto.randomUUID(), name: "notes.create", args: { id: id(n), title: `n${n}` } },
          ],
        }),
      }),
    );
  const fetches: { keys: unknown[] }[] = [];
  const name = `loader-${++dbCount}`;
  const client = await openClient({
    name,
    schemaHash: "1",
    url: URL_BASE,
    scopes: ["a"],
    headers: { authorization: "Bearer ann" },
    collections,
    appliers: {},
    storage: await sqlite.open(name),
    batchMs,
    fetch: async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === "/pull" && failPull())
        return Response.json({ error: { code: "internal_error" } }, { status: 500 });
      if (new URL(req.url).pathname === "/fetch") {
        fetches.push((await req.clone().json()) as { keys: unknown[] });
        if (fail()) return Response.json({ error: { code: "internal_error" } }, { status: 500 });
      }
      return server.handle(req);
    },
  });
  opened.push(client);
  if (lead) await vi.waitFor(() => expect(client.leading()).toBe(true));
  return { client, fetches, notes: client.store.collection("note") };
}

it("sends 50 asks made in one tick as one request, duplicates collapsed", async () => {
  const { client, fetches, notes } = await open();
  for (let n = 1; n <= 50; n++) notes.read({ id: id(((n - 1) % 25) + 1) });
  await vi.waitFor(() => expect(notes.read({ id: id(25) }).loaded).toBe(true));
  await client.sync();
  expect(fetches).toHaveLength(1);
  expect(fetches[0]!.keys).toHaveLength(25);
});

it("collects asks made within the batch window, across ticks, into one request", async () => {
  // A wide window, so a slow machine can't split the two asks.
  const { client, fetches, notes } = await open({ batchMs: 300 });
  notes.read({ id: id(1) });
  await new Promise((r) => setTimeout(r, 20));
  notes.read({ id: id(2) });
  await vi.waitFor(() => expect(notes.read({ id: id(2) }).loaded).toBe(true));
  await client.sync();
  expect(fetches).toHaveLength(1);
  expect(fetches[0]!.keys).toHaveLength(2);
});

it("sends nothing for an ask the store already holds in full, or one in flight", async () => {
  const { client, fetches, notes } = await open();
  const pending = client.prefetch("note", { id: id(1) });
  notes.read({ id: id(1) }); // in flight
  await pending;
  notes.read({ id: id(1) }); // held
  await client.prefetch("note", { id: id(1) });
  await client.sync();
  expect(fetches).toHaveLength(1);
});

it("prefetches a set: a later read of it sends nothing more", async () => {
  const { client, fetches, notes } = await open();
  const prefetched = client.prefetch("note", { field: "title", value: "n3" });
  expect(notes.read({ field: "title", value: "n3" }).loaded).toBe(false);
  await prefetched;
  const read = notes.read({ field: "title", value: "n3" });
  expect(read.loaded).toBe(true);
  expect(read.rows.map((r) => r.id)).toEqual([id(3)]);
  await client.sync();
  expect(fetches).toHaveLength(1);
});

it("rejects every asker when the batch fails, then retries it on the backoff", async () => {
  let failing = true;
  const { client, fetches, notes } = await open({ fail: () => failing });
  const asks = [client.prefetch("note", { id: id(1) }), client.prefetch("note", { id: id(2) })];
  for (const ask of asks) await expect(ask).rejects.toThrow();
  expect(fetches).toHaveLength(1);
  failing = false;
  await vi.waitFor(() => expect(notes.read({ id: id(2) }).loaded).toBe(true), { timeout: 3000 });
  expect(fetches).toHaveLength(2);
  expect(fetches[1]!.keys).toHaveLength(2);
});

it("fetches an ask made before the tab started syncing, once it does", async () => {
  const { client, fetches } = await open({ lead: false });
  expect(client.leading()).toBe(false);
  await client.prefetch("note", { id: id(1) });
  expect(fetches).toHaveLength(1);
});

it("rejects a prefetch the server refuses, and one an on-demand kind can never answer", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { client } = await open();
  await expect(client.prefetch("note", { id: "not-a-uuid" })).rejects.toThrow();
  await expect(client.prefetch("note")).rejects.toThrow(/key/);
  // The same rejected promise each time, so a suspended render can tell it has settled.
  const again = client.prefetch("note", { id: "not-a-uuid" });
  expect(client.prefetch("note", { id: "not-a-uuid" })).toBe(again);
  await expect(again).rejects.toThrow();
  expect(client.prefetch("note")).toBe(client.prefetch("note"));
});

it("hands out one promise per set while it loads", async () => {
  const { client } = await open();
  const first = client.prefetch("note", { id: id(1) });
  expect(client.prefetch("note", { id: id(1) })).toBe(first);
  await first;
});

it("rejects only the refused key: the rest of the batch loads and the round succeeds", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { client } = await open();
  const good = client.prefetch("note", { id: id(1) });
  const bad = client.prefetch("note", { id: "not-a-uuid" });
  await expect(bad).rejects.toThrow();
  await good;
  await client.sync();
  expect(client.status().error).toBeUndefined();
  // Asked again, it is refused again, without a request.
  await expect(client.prefetch("note", { id: "not-a-uuid" })).rejects.toThrow();
});

it("keeps waiting through rounds that fail before its fetch is sent", async () => {
  let failing = true;
  const { client, fetches } = await open({ failPull: () => failing });
  let outcome: string | undefined;
  const ask = client.prefetch("note", { id: id(1) });
  ask.then(
    () => (outcome = "loaded"),
    () => (outcome = "rejected"),
  );
  await client.sync().catch(() => {});
  await client.sync().catch(() => {});
  expect(client.status().error).toBeDefined();
  expect(outcome).toBeUndefined();
  failing = false;
  await client.sync();
  await ask;
  expect(fetches).toHaveLength(1);
});
