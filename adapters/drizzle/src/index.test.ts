// The change log and pull route on a real Postgres (PGlite), against the rules in docs/protocol.md.
import { PGlite } from "@electric-sql/pglite";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { and, eq, gt, inArray } from "drizzle-orm";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Command, PullResponse, PushResponse } from "@tideline/protocol";
import { CommandError } from "@tideline/protocol/server";

import { bumpEpoch, createTideline, recordChange } from "./index.ts";
import * as tidelineSchema from "./schema.ts";

const notes = pgTable("notes", { id: uuid().primaryKey(), scope: text().notNull(), title: text() });
const schema = { ...tidelineSchema, notes };

const openDb = () => drizzle(new PGlite(), { schema });
type Db = ReturnType<typeof openDb>;

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

// One PGlite and one DDL per file; each test gets an empty public schema. Booting PGlite and
// generating the DDL take ~2 s, which per test overran the hook timeout on the 2-core CI runner (#71).
let db: Db;
let ddl: string[];
beforeAll(async () => {
  db = openDb();
  await db.$client.waitReady;
  ddl = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema));
}, 60_000);
beforeEach(async () => {
  await db.execute("drop schema public cascade");
  await db.execute("create schema public");
  for (const statement of ddl) await db.execute(statement);
}, 1000);

/** One host-app write: the row and its change, in one transaction. */
const write = (scope: string, n: number, title: string | null) =>
  db.transaction(async (tx) => {
    if (title === null) await tx.delete(notes).where(eq(notes.id, id(n)));
    else
      await tx
        .insert(notes)
        .values({ id: id(n), scope, title })
        .onConflictDoUpdate({ target: notes.id, set: { title } });
    return recordChange(tx, { scope, kind: "note", id: id(n), deleted: title === null });
  });

describe("recordChange", () => {
  it("numbers changes per scope in commit order, and versions per row", async () => {
    expect(await write("a", 1, "one")).toEqual({ seq: 1, version: 1 });
    expect(await write("a", 1, "uno")).toEqual({ seq: 2, version: 2 });
    expect(await write("b", 2, "two")).toEqual({ seq: 1, version: 1 });
    expect(await write("a", 3, "three")).toEqual({ seq: 3, version: 1 });
    expect(await write("a", 1, null)).toEqual({ seq: 4, version: 3 });
  });

  it("takes nothing when the caller's transaction rolls back", async () => {
    await expect(
      db.transaction(async (tx) => {
        await recordChange(tx, { scope: "a", kind: "note", id: id(1) });
        throw new Error("the host's write failed");
      }),
    ).rejects.toThrow("the host's write failed");
    expect(await write("a", 1, "one")).toEqual({ seq: 1, version: 1 });
  });

  it("raises a row's version once per command, however often it is recorded", async () => {
    await write("a", 1, "one");
    const twice = await db.transaction(async (tx) => {
      const first = await recordChange(tx, { scope: "a", kind: "note", id: id(1) });
      const again = await recordChange(tx, { scope: "a", kind: "note", id: id(1), deleted: true });
      return [first, again];
    });
    expect(twice).toEqual([
      { seq: 2, version: 2 },
      { seq: 2, version: 2 },
    ]);
    const log = await db.select().from(tidelineSchema.tidelineChanges);
    expect(log.map((e) => [e.seq, e.version, e.deleted])).toEqual([
      [1, 1, false],
      [2, 2, true],
    ]);
    expect(await write("a", 1, "back")).toEqual({ seq: 3, version: 3 });
  });

  it("logs nothing for a row created and deleted in one transaction", async () => {
    await write("a", 1, "one");
    await db.transaction(async (tx) => {
      await recordChange(tx, { scope: "a", kind: "note", id: id(2) });
      await recordChange(tx, { scope: "a", kind: "note", id: id(2), deleted: true });
    });
    const log = await db.select().from(tidelineSchema.tidelineChanges);
    expect(log.map((e) => [e.objectId, e.version, e.deleted])).toEqual([[id(1), 1, false]]);
    expect(await write("a", 2, "two")).toMatchObject({ version: 1 });
  });
});

describe("pull", () => {
  const READS: Record<string, string[]> = { ann: ["a"], cat: ["a", "b"] };
  const tideline = () =>
    createTideline({
      db,
      authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
      canRead: (user, scope) => READS[user]?.includes(scope) ?? false,
      canWrite: () => false,
      commands: {},
      rows: async (tx, scope, kind, ids) =>
        kind !== "note"
          ? []
          : (
              await tx
                .select()
                .from(notes)
                .where(and(eq(notes.scope, scope), inArray(notes.id, ids)))
            ).map((n) => ({ id: n.id, data: { title: n.title } })),
    });
  const get = (query: string, auth: string | null = "Bearer ann") =>
    tideline().GET(
      new Request(`http://app/api/tideline/pull?${query}`, {
        headers: auth ? { authorization: auth } : {},
      }),
    );
  const pull = async (query: string) => {
    const res = await get(query);
    expect(res.status).toBe(200);
    return (await res.json()) as PullResponse;
  };

  it("bootstraps an empty scope at seq 0 with an epoch, writing nothing", async () => {
    const page = await pull("scope=a");
    expect(page).toMatchObject({ scope: "a", seq: 0, has_more: false, reset: false });
    expect(page.epoch).toMatch(/.+/);
    expect((await pull("scope=a")).epoch).toBe(page.epoch);
    expect(await db.select().from(tidelineSchema.tidelineCounters)).toEqual([]);
  });

  it("tombstones a row the hook leaves out, at its last version", async () => {
    await write("a", 1, "one");
    await write("a", 1, "uno");
    await db
      .update(notes)
      .set({ scope: "elsewhere" })
      .where(eq(notes.id, id(1)));
    const page = await pull("scope=a");
    expect(page.rows).toEqual([]);
    expect(page.deleted).toEqual([{ kind: "note", id: id(1), version: 2 }]);
  });

  it("pages and resets by the log, not the counter", async () => {
    for (let n = 1; n <= 3; n++) await write("a", n, `n${n}`);
    const { epoch } = await pull("scope=a");
    // The log lost its tail (a partial restore): the counter still says 3.
    await db
      .delete(tidelineSchema.tidelineChanges)
      .where(gt(tidelineSchema.tidelineChanges.seq, 1));
    expect(await pull(`scope=a&since=1&epoch=${epoch}`)).toMatchObject({
      seq: 1,
      has_more: false,
      reset: false,
    });
    const past = await pull(`scope=a&since=2&epoch=${epoch}`);
    expect(past).toMatchObject({ seq: 1, has_more: false, reset: true });
  });

  it("returns each changed row once at its current version, and tombstones", async () => {
    await write("a", 1, "one");
    await write("a", 2, "two");
    await write("a", 1, "uno");
    await write("a", 2, null);
    await write("b", 3, "elsewhere");
    const page = await pull("scope=a");
    expect(page.seq).toBe(4);
    expect(page.rows).toEqual([{ kind: "note", id: id(1), version: 2, data: { title: "uno" } }]);
    expect(page.deleted).toEqual([{ kind: "note", id: id(2), version: 2 }]);
  });

  it("reads after since, pages by limit and caps it", async () => {
    for (let n = 1; n <= 3; n++) await write("a", n, `n${n}`);
    const { epoch } = await pull("scope=a");
    const first = await pull(`scope=a&since=1&epoch=${epoch}&limit=1`);
    expect(first).toMatchObject({ seq: 2, has_more: true, reset: false });
    expect(first.rows.map((r) => r.id)).toEqual([id(2)]);
    const rest = await pull(`scope=a&since=2&epoch=${epoch}&limit=99999`);
    expect(rest).toMatchObject({ seq: 3, has_more: false });
    const none = await pull(`scope=a&since=3&epoch=${epoch}`);
    expect(none).toMatchObject({ seq: 3, rows: [], deleted: [], has_more: false });
  });

  it("resets on a stale or missing epoch, or since past the last seq", async () => {
    await write("a", 1, "one");
    await write("a", 2, "two");
    const { epoch } = await pull("scope=a");
    for (const q of [`since=1&epoch=stale`, `since=1`, `since=9&epoch=${epoch}`]) {
      const page = await pull(`scope=a&${q}`);
      expect(page).toMatchObject({ reset: true, seq: 2, epoch });
      expect(page.rows).toHaveLength(2);
    }
    expect((await pull(`scope=a&since=0&epoch=stale`)).reset).toBe(false);
  });

  it("bumpEpoch starts every client of the scope over", async () => {
    await write("a", 1, "one");
    const { epoch } = await pull("scope=a");
    await db.transaction((tx) => bumpEpoch(tx, "a"));
    const page = await pull(`scope=a&since=1&epoch=${epoch}`);
    expect(page.reset).toBe(true);
    expect(page.epoch).not.toBe(epoch);
  });

  it("answers 401, 403, 400 and 404 in the protocol's shape", async () => {
    const error = async (res: Response) => [res.status, (await res.json()).error.code];
    expect(await error(await get("scope=a", null))).toEqual([401, "unauthenticated"]);
    expect(await error(await get("scope=b"))).toEqual([403, "scope_forbidden"]);
    expect(await error(await get("scope=a&since=x"))).toEqual([400, "invalid_request"]);
    expect(await error(await get("since=1"))).toEqual([400, "invalid_request"]);
    const other = await tideline().GET(new Request("http://app/api/tideline/nope"));
    expect(other.status).toBe(404);
  });

  it("answers 426 to another protocol version on a route that never signs in", async () => {
    const headers = { "tideline-protocol": "2" };
    const url = "http://app/api/tideline/nope";
    for (const res of [
      await tideline().GET(new Request(url, { headers })),
      await tideline().POST(new Request(url, { method: "POST", headers })),
    ]) {
      expect(res.status).toBe(426);
      expect((await res.json()).error.code).toBe("protocol_mismatch");
    }
  });
});

describe("push", () => {
  const WRITES: Record<string, string[]> = { ann: ["a"] };
  const tideline = () =>
    createTideline({
      db,
      authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
      canRead: (user, scope) => ["ann", "cat"].includes(user) && scope === "a",
      canWrite: (user, scope) => WRITES[user]?.includes(scope) ?? false,
      rows: async () => [],
      commands: {
        "notes.create": async (tx, args, { scope }) => {
          await tx.insert(notes).values({ id: String(args.id), scope, title: String(args.title) });
          if (args.title === "refused") throw new CommandError("too_rude", "No.");
          if (args.title === "bug") throw new Error("a host bug");
          if (args.title === "deadlock")
            throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
          await recordChange(tx, { scope, kind: "note", id: String(args.id) });
          return { id: args.id };
        },
        "notes.flash": async (tx, args, { scope }) => {
          await recordChange(tx, { scope, kind: "note", id: String(args.id) });
          await recordChange(tx, { scope, kind: "note", id: String(args.id), deleted: true });
        },
      },
    });
  const push = async (commands: Command[], auth = "Bearer ann", scope = "a") => {
    const res = await tideline().POST(
      new Request("http://app/api/tideline/push", {
        method: "POST",
        headers: { authorization: auth },
        body: JSON.stringify({ scope, commands }),
      }),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as PushResponse).results;
  };
  const create = (n: number, title = `n${n}`, base_versions?: Command["base_versions"]) => ({
    id: id(100 + n),
    name: "notes.create",
    args: { id: id(n), title },
    ...(base_versions && { base_versions }),
  });

  it("runs each command in order and answers its receipt with the scope's seq", async () => {
    expect(await push([create(1), create(2)])).toEqual([
      { id: id(101), status: "accepted", seq: 1, result: { id: id(1) } },
      { id: id(102), status: "accepted", seq: 2, result: { id: id(2) } },
    ]);
  });

  it("answers a command that left no change with the log's last seq, so a pull reaches it", async () => {
    await push([create(1)]);
    const flash = { id: id(150), name: "notes.flash", args: { id: id(2) } };
    expect(await push([flash])).toEqual([{ id: id(150), status: "accepted", seq: 1 }]);
  });

  it("fails the push, so the client resends, when a claimed receipt is not there to replay", async () => {
    // A receipt that vanished after its claim: the insert conflicts in spirit but nothing is visible.
    await db.execute(
      "create function skip() returns trigger language plpgsql as $$ begin return null; end $$",
    );
    await db.execute(
      "create trigger skip before insert on tideline_receipts for each row execute function skip()",
    );
    const res = await tideline().POST(
      new Request("http://app/api/tideline/push", {
        method: "POST",
        headers: { authorization: "Bearer ann" },
        body: JSON.stringify({ scope: "a", commands: [create(1)] }),
      }),
    );
    expect(res.status).toBe(500);
  });

  it("replays a seen command id's first receipt without running it again", async () => {
    const [first] = await push([create(1)]);
    expect(await push([create(1, "again")])).toEqual([first]);
    const [raced, racer] = await Promise.all([push([create(2)]), push([create(2)])]);
    expect(raced).toEqual(racer);
    expect(await db.select().from(tidelineSchema.tidelineChanges)).toHaveLength(2);
  });

  it("refuses, rolls back and stores a host refusal or a bug, and runs the rest", async () => {
    const results = await push([create(1, "refused"), create(2, "bug"), create(3)]);
    expect(results).toEqual([
      { id: id(101), status: "rejected", code: "too_rude", message: "No." },
      { id: id(102), status: "rejected", code: "internal_error" },
      { id: id(103), status: "accepted", seq: 1, result: { id: id(3) } },
    ]);
    expect((await db.select().from(notes)).map((n) => n.id)).toEqual([id(3)]);
    expect(await push([create(1)])).toEqual([results[0]]);
  });

  it("fails the push on a deadlock, storing nothing for that command", async () => {
    const res = await tideline().POST(
      new Request("http://app/api/tideline/push", {
        method: "POST",
        headers: { authorization: "Bearer ann" },
        body: JSON.stringify({ scope: "a", commands: [create(1), create(2, "deadlock")] }),
      }),
    );
    expect(res.status).toBe(500);
    const stored = await db.select().from(tidelineSchema.tidelineReceipts);
    expect(stored.map((r) => r.commandId)).toEqual([id(101)]);
  });

  it("rejects an unknown command and goes on", async () => {
    const unknown = { id: id(109), name: "notes.nope", args: {} };
    const [r1, r2] = await push([unknown, create(1)]);
    expect(r1).toEqual({ id: id(109), status: "rejected", code: "unknown_command" });
    expect(r2!.status).toBe("accepted");
  });

  it("conflicts on a stale base version, writing nothing", async () => {
    await write("a", 1, "one");
    await write("a", 1, "uno");
    const base = (version: number) => [{ kind: "note", id: id(1), version }];
    const [conflicted] = await push([create(2, "x", base(1))]);
    expect(conflicted).toEqual({
      id: id(102),
      status: "conflicted",
      code: "version_conflict",
      message: "Someone changed this first.",
      result: { current: base(2) },
    });
    expect((await push([create(3, "y", base(2))]))[0]!.status).toBe("accepted");
  });

  it("denies a reader every command without storing it, but replays a writer's receipt", async () => {
    const denied = { id: id(101), status: "rejected", code: "permission_denied" };
    expect(await push([create(1)], "Bearer cat")).toEqual([denied]);
    const [first] = await push([create(1)]);
    expect(first!.status).toBe("accepted");
    expect(await push([create(1)], "Bearer cat")).toEqual([first]);
  });

  it("rejects an id already used in another scope", async () => {
    await db.insert(tidelineSchema.tidelineReceipts).values({
      commandId: id(101),
      scope: "b",
      receipt: { id: id(101), status: "accepted", seq: 9 },
    });
    expect(await push([create(1)])).toEqual([
      { id: id(101), status: "rejected", code: "command_id_in_use" },
    ]);
  });

  it("answers 401, 403, 400 and 413 in the protocol's shape", async () => {
    const send = (body: string, auth: string | null = "Bearer ann") =>
      tideline().POST(
        new Request("http://app/api/tideline/push", {
          method: "POST",
          headers: auth ? { authorization: auth } : {},
          body,
        }),
      );
    const error = async (res: Response) => [res.status, (await res.json()).error.code];
    const body = (scope: string, commands: unknown[]) => JSON.stringify({ scope, commands });
    expect(await error(await send(body("a", [create(1)]), null))).toEqual([401, "unauthenticated"]);
    expect(await error(await send(body("a", [create(1)]), "Bearer bob"))).toEqual([
      403,
      "scope_forbidden",
    ]);
    expect(await error(await send("{"))).toEqual([400, "invalid_request"]);
    expect(await error(await send(body("a", [{ id: id(1), args: {} }])))).toEqual([
      400,
      "invalid_request",
    ]);
    const many = Array.from({ length: 201 }, (_, n) => create(n));
    expect(await error(await send(body("a", many)))).toEqual([413, "batch_too_large"]);
    expect(await error(await send(body("a", [create(1, "x".repeat(1 << 20))])))).toEqual([
      413,
      "batch_too_large",
    ]);
  });
});

describe("stream", () => {
  // One instance for the stream and the push that pokes it.
  let tideline: ReturnType<typeof createTideline<string>>;
  beforeEach(() => {
    tideline = createTideline({
      db,
      authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
      canRead: (user, scope) => user === "ann" && scope === "a",
      canWrite: () => true,
      rows: async () => [],
      commands: {
        "notes.create": async (tx, args, { scope }) => {
          await tx.insert(notes).values({ id: String(args.id), scope, title: "t" });
          await recordChange(tx, { scope, kind: "note", id: String(args.id) });
        },
      },
    });
  });
  const open = (query: string, auth = "Bearer ann") =>
    tideline.GET(
      new Request(`http://app/api/tideline/stream?${query}`, { headers: { authorization: auth } }),
    );

  /** The next `seq` event's data. */
  async function* events(res: Response) {
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.match(/^event: seq\ndata: (.*)$/m);
          if (data) yield JSON.parse(data[1]!);
        }
      }
    } finally {
      await reader.cancel();
    }
  }

  it("opens with the scope's position and sends each move a push makes", async () => {
    await write("a", 1, "one");
    const res = await open("scope=a");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const seen = events(res);
    const first = (await seen.next()).value;
    expect(first).toMatchObject({ scope: "a", seq: 1 });
    expect(first.epoch).toMatch(/.+/);
    await tideline.POST(
      new Request("http://app/api/tideline/push", {
        method: "POST",
        headers: { authorization: "Bearer ann" },
        body: JSON.stringify({
          scope: "a",
          commands: [{ id: id(100), name: "notes.create", args: { id: id(2) } }],
        }),
      }),
    );
    expect((await seen.next()).value).toEqual({ ...first, seq: 2 });
    await seen.return(undefined);
  });

  it("answers 401, 403 and 400 before opening", async () => {
    const status = async (res: Response) => [res.status, (await res.json()).error.code];
    expect(await status(await open("scope=a", ""))).toEqual([401, "unauthenticated"]);
    expect(await status(await open("scope=b"))).toEqual([403, "scope_forbidden"]);
    expect(await status(await open(""))).toEqual([400, "invalid_request"]);
  });
});
