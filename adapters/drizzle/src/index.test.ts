// The change log and pull route on a real Postgres (PGlite), against the rules in docs/protocol.md.
import { PGlite } from "@electric-sql/pglite";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { and, eq, gt, inArray } from "drizzle-orm";
import { pgTable, text, uuid } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { beforeEach, describe, expect, it } from "vitest";

import type { PullResponse } from "@tideline/protocol";

import { bumpEpoch, createTideline, recordChange } from "./index.ts";
import * as tidelineSchema from "./schema.ts";

const notes = pgTable("notes", { id: uuid().primaryKey(), scope: text().notNull(), title: text() });
const schema = { ...tidelineSchema, notes };

async function freshDb() {
  const db = drizzle(new PGlite(), { schema });
  const ddl = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema));
  for (const statement of ddl) await db.execute(statement);
  return db;
}
type Db = Awaited<ReturnType<typeof freshDb>>;

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

let db: Db;
beforeEach(async () => {
  db = await freshDb();
});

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
});

describe("pull", () => {
  const READS: Record<string, string[]> = { ann: ["a"], cat: ["a", "b"] };
  const tideline = () =>
    createTideline({
      db,
      authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
      canRead: (user, scope) => READS[user]?.includes(scope) ?? false,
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
});
