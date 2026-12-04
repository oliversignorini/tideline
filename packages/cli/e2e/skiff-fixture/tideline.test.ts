// skiff's test/db/tideline.test.ts in e2e/skiff.test.ts's scratch copy: the notes sync through the
// route `tideline init` wrote, on the migration `db:generate` made from its schema line, and the
// browser half it wrote (lib/tideline/client.tsx) syncs them through that route.
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  openCommands,
  openLocalStore,
  openOutbox,
  openSqliteStorage,
  openSync,
} from "@tideline/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { AuthedUser } from "@/lib/auth/session";
import { GET, POST } from "@/app/api/tideline/[...path]/route";
import { appliers, collections, SCHEMA_HASH, TIDELINE_URL } from "@/lib/tideline/client";
import { createSync } from "@/lib/tideline/server";
import { closeTestDb, makeUser, testDb } from "./helpers";

afterAll(closeTestDb);

describe("tideline init on skiff", () => {
  it("the route answers 401 to nobody", async () => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    const res = await GET(new Request("http://app.test/api/tideline/pull?scope=x"));
    expect(res.status).toBe(401);
    expect(POST).toBeTypeOf("function");
  });

  it("a note pushed comes back on pull, its delete as a tombstone, and only to its owner", async () => {
    const db = testDb();
    const a = await makeUser(db, "a");
    const b = await makeUser(db, "b");
    const users: Record<string, AuthedUser> = { [a.id]: a, [b.id]: b };
    const sync = createSync(db, async (req) => users[req.headers.get("x-user") ?? ""] ?? null);
    const call = (as: string, path: string, body?: unknown) =>
      (body ? sync.POST : sync.GET)(
        new Request(`http://app.test/api/tideline${path}`, {
          method: body ? "POST" : "GET",
          headers: { "x-user": as, "content-type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        }),
      );
    const push = async (name: string, args: object) => {
      const res = await call(a.id, "/push", {
        scope: a.id,
        commands: [{ id: randomUUID(), name, args }],
      });
      expect(res.status).toBe(200);
      return (await res.json()).results[0];
    };
    const pull = async () => (await call(a.id, `/pull?scope=${a.id}`)).json();

    const id = randomUUID();
    expect(await push("notes.create", { id, title: "Synced" })).toMatchObject({
      status: "accepted",
    });
    expect((await pull()).rows).toContainEqual(
      expect.objectContaining({
        kind: "note",
        id,
        data: expect.objectContaining({ title: "Synced" }),
      }),
    );
    expect(await push("notes.delete", { id })).toMatchObject({ status: "accepted" });
    const after = await pull();
    expect(after.rows).toEqual([]);
    expect(after.deleted).toContainEqual(expect.objectContaining({ id }));
    expect((await call(b.id, `/pull?scope=${a.id}`)).status).toBe(403);
  });
  it("the browser half init wrote syncs a note through the route, at the URL it baked in", async () => {
    const db = testDb();
    const a = await makeUser(db, "browser");
    const sync = createSync(db, async () => a);
    // Next's routing: only paths under the route file init wrote reach it.
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (!path.startsWith("/api/tideline/")) return new Response("not found", { status: 404 });
      const req = new Request(`http://app.test${path}`, init);
      return req.method === "POST" ? sync.POST(req) : sync.GET(req);
    }) as typeof globalThis.fetch;
    const alwaysOnline = { online: () => true, subscribe: () => () => {} };

    // The core <TidelineSync> runs, on node:sqlite in place of IndexedDB and Web Locks.
    async function open() {
      const sqlite = new DatabaseSync(":memory:");
      const storage = await openSqliteStorage({
        execAsync: async (sql) => void sqlite.exec(sql),
        runAsync: async (sql, ...params) => sqlite.prepare(sql).run(...(params as SQLInputValue[])),
        getFirstAsync: async <T>(sql: string, ...params: string[]) =>
          (sqlite.prepare(sql).get(...params) as T | undefined) ?? null,
        getAllAsync: async <T>(sql: string, ...params: string[]) =>
          sqlite.prepare(sql).all(...params) as T[],
        closeSync: () => sqlite.close(),
      });
      const store = await openLocalStore({ storage, schemaHash: SCHEMA_HASH });
      const outbox = await openOutbox(storage);
      const commands = openCommands({ store, outbox, appliers });
      const client = await openSync({
        url: TIDELINE_URL,
        scopes: [a.id],
        storage,
        store,
        outbox,
        commands,
        fetch,
        network: alwaysOnline,
        live: false,
      });
      return { store, commands, client };
    }

    expect(Object.keys(collections)).toEqual(["note"]);
    const writer = await open();
    const id = randomUUID();
    await writer.commands.run(a.id, "notes.create", {
      id,
      title: "From the browser",
      created_at: new Date().toISOString(),
    });
    await writer.client.sync();
    expect(writer.client.status()).toMatchObject({ pending: 0, error: undefined });
    writer.client.close();

    const reader = await open();
    await reader.client.sync();
    // A kind is read from disk on first use (D22): wait for it before reading the row.
    await vi.waitFor(() =>
      expect(reader.store.synced("note", id)?.data).toMatchObject({ title: "From the browser" }),
    );
    reader.client.close();
  });
});
