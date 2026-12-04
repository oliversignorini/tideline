// tideline.sql on a real Postgres (PGlite): the trigger-written change log, claims and pull, against
// the rules in docs/protocol.md. The HTTP side runs against a live Supabase in the demo's conformance test.
import { readFileSync } from "node:fs";

import { PGlite, type Transaction } from "@electric-sql/pglite";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const sql = readFileSync(new URL("./tideline.sql", import.meta.url), "utf8");
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.waitReady;
}, 60_000);
beforeEach(async () => {
  await db.exec(`
    drop schema public cascade; create schema public;
    do $$ begin
      if not exists (select from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
      if not exists (select from pg_roles where rolname = 'service_role') then create role service_role; end if;
    end $$;
    grant usage on schema public to anon, authenticated, service_role;
  `);
  await db.exec(sql);
  await db.exec(`
    create table public.notes (id uuid primary key, scope text not null, title text);
    grant all on public.notes to authenticated;
    create trigger tideline after insert or update or delete on public.notes
      for each row execute function public.tideline_track('note', 'scope');
  `);
}, 10_000);

type Q = PGlite | Transaction;
const one = async <T>(q: Q, text: string, params: unknown[] = []) =>
  (await q.query<{ v: T }>(text, params)).rows[0]!.v;
const log = async (scope: string) =>
  (
    await db.query(
      "select seq, object_id as id, version, deleted, command_id from tideline_changes where scope = $1 order by seq",
      [scope],
    )
  ).rows;

/** A write the way PostgREST runs one: in a transaction, with the request's headers in a setting. */
async function write(statements: string[], command?: Record<string, unknown>) {
  await db.transaction(async (tx) => {
    if (command)
      await tx.query("select set_config('request.headers', $1, true)", [
        JSON.stringify({ "x-tideline-command": JSON.stringify(command) }),
      ]);
    for (const s of statements) await tx.exec(s);
  });
}
const put = (scope: string, n: number, title: string) =>
  `insert into notes values ('${id(n)}', '${scope}', '${title}')
   on conflict (id) do update set title = excluded.title, scope = excluded.scope`;
const del = (n: number) => `delete from notes where id = '${id(n)}'`;

const claim = (n: number, scope = "a", stale = "10 minutes", bases: unknown[] = []) =>
  one<{ token?: string; receipt?: unknown; running?: boolean }>(
    db,
    "select tideline_claim($1, $2, $3, $4::interval) v",
    [id(n), scope, JSON.stringify(bases), stale],
  );
const finish = (n: number, token: string, receipt: unknown) =>
  one(db, "select tideline_finish($1, $2, $3) v", [id(n), token, JSON.stringify(receipt)]);

describe("the change log", () => {
  it("numbers changes per scope in commit order, versions per row, and logs deletes as tombstones", async () => {
    await write([put("a", 1, "one")]);
    await write([put("a", 1, "uno")]);
    await write([put("b", 2, "two")]);
    await write([del(1)]);
    expect(await log("a")).toMatchObject([
      { seq: 1, id: id(1), version: 1, deleted: false },
      { seq: 2, id: id(1), version: 2, deleted: false },
      { seq: 3, id: id(1), version: 3, deleted: true },
    ]);
    expect(await log("b")).toMatchObject([{ seq: 1, id: id(2), version: 1 }]);
  });

  it("gives a row written twice in one transaction one entry, and a row made and deleted in one none", async () => {
    await write([put("a", 1, "one"), put("a", 1, "uno"), put("a", 2, "two"), del(2)]);
    expect(await log("a")).toMatchObject([{ seq: 1, id: id(1), version: 1, deleted: false }]);
    await write([put("a", 1, "eins"), del(1)]);
    expect(await log("a")).toMatchObject([{ id: id(1) }, { id: id(1), version: 2, deleted: true }]);
  });

  it("takes nothing when the write rolls back", async () => {
    await expect(write([put("a", 1, "one"), "select 1/0"])).rejects.toThrow();
    expect(await log("a")).toEqual([]);
  });

  it("logs a row moved to another scope as a tombstone in the old one", async () => {
    await write([put("a", 1, "one")]);
    await write([put("b", 1, "one")]);
    expect(await log("a")).toMatchObject([{ version: 1 }, { version: 2, deleted: true }]);
    expect(await log("b")).toMatchObject([{ version: 1, deleted: false }]);
  });

  it("can't be read or called by the browser's roles", async () => {
    await db.exec("set role authenticated");
    try {
      await expect(db.query("select * from tideline_changes")).rejects.toThrow(/permission/);
      await expect(db.query("select tideline_pull('a', 0, null, 10)")).rejects.toThrow(
        /permission/,
      );
      // The trigger still fires for them.
      await db.exec(put("a", 1, "one"));
    } finally {
      await db.exec("reset role");
    }
    expect(await log("a")).toHaveLength(1);
  });
});

describe("commands", () => {
  it("tags a write made under the command's claim, and refuses one made without it", async () => {
    const { token } = await claim(1);
    await expect(write([put("a", 1, "one")], { id: id(1), token: id(9) })).rejects.toThrow(
      /not running/,
    );
    await write([put("a", 1, "one")], { id: id(1), token });
    expect(await log("a")).toMatchObject([{ command_id: id(1) }]);
  });

  it("refuses a write when a base row moved, unless this command moved it", async () => {
    await write([put("a", 1, "one")]);
    // The base versions ride with the claim, not the request: a header has no room for many.
    const { token } = await claim(2, "a", "10 minutes", [{ kind: "note", id: id(1), version: 1 }]);
    const cmd = { id: id(2), token };
    // Two calls of one command: the second sees its own first change, not someone else's.
    await write([put("a", 1, "uno")], cmd);
    await write([put("a", 1, "eins")], cmd);
    expect(await log("a")).toHaveLength(3);
    await write([put("a", 1, "un")]);
    await expect(write([put("a", 1, "ein")], cmd)).rejects.toMatchObject({ code: "PT409" });
    const other = await claim(3, "a", "10 minutes", [{ kind: "note", id: id(7), version: 1 }]);
    const missing = { id: id(3), token: other.token };
    await expect(write([put("a", 1, "ein")], missing)).rejects.toMatchObject({ code: "PT409" });
    expect(await log("a")).toHaveLength(4);
  });

  it("claims an id once, answers its receipt after, and never another scope's", async () => {
    const { token } = await claim(1);
    expect(token).toBeTruthy();
    expect(await claim(1)).toEqual({ running: true });
    await write([put("a", 5, "x")]);
    await write([put("a", 1, "one")], { id: id(1), token });
    await write([put("a", 6, "y")]);
    const receipt = { id: id(1), status: "accepted", seq: 2, result: { id: id(1) } };
    expect(await finish(1, token!, { status: "accepted", result: { id: id(1) } })).toEqual(receipt);
    expect(await claim(1)).toEqual({ receipt });
    expect(await claim(1, "b")).toEqual({
      receipt: { id: id(1), status: "rejected", code: "command_id_in_use" },
    });
    expect(await one(db, "select tideline_receipt($1, 'a') v", [id(1)])).toEqual(receipt);
    // A command that wrote nothing is at the scope's last seq.
    const second = await claim(2);
    expect(await finish(2, second.token!, { status: "accepted" })).toEqual({
      id: id(2),
      status: "accepted",
      seq: 3,
    });
    const third = await claim(3);
    const rejected = { id: id(3), status: "rejected", code: "not_found", message: "No." };
    expect(await finish(3, third.token!, rejected)).toEqual(rejected);
    // A finish under a lost claim answers what stands.
    expect(await finish(3, third.token!, { status: "accepted" })).toEqual(rejected);
  });

  it("settles a stale claim from its committed writes, or hands it over", async () => {
    const { token } = await claim(1);
    await write([put("a", 1, "one")], { id: id(1), token });
    expect(await claim(1, "a", "0 seconds")).toEqual({
      receipt: { id: id(1), status: "accepted", seq: 1 },
    });
    const first = await claim(2);
    const second = await claim(2, "a", "0 seconds");
    expect(second.token).toBeTruthy();
    expect(second.token).not.toBe(first.token);
    // The first runner lost it: its writes are refused.
    await expect(write([put("a", 2, "two")], { id: id(2), token: first.token })).rejects.toThrow(
      /not running/,
    );
  });

  it("claims, settles and releases a push's commands in one call each, in order", async () => {
    const all = <T>(fn: string, arg: unknown) =>
      one<T>(db, `select ${fn}($1) v`, [typeof arg === "string" ? arg : JSON.stringify(arg)]);
    const [first, second] = await one<{ token: string }[]>(
      db,
      "select tideline_claim_all($1, 'a') v",
      [JSON.stringify([{ id: id(1) }, { id: id(2) }])],
    );
    await write([put("a", 1, "one")], { id: id(1), token: first!.token });
    expect(
      await all("tideline_finish_all", [
        { command: id(1), token: first!.token, receipt: { status: "accepted" } },
      ]),
    ).toEqual([{ id: id(1), status: "accepted", seq: 1 }]);
    expect(await all("tideline_release_all", [{ command: id(2), token: second!.token }])).toEqual([
      null,
    ]);
    expect(
      await one(db, "select tideline_claim_all($1, 'a') v", [
        JSON.stringify([{ id: id(1) }, { id: id(2) }]),
      ]),
    ).toEqual([
      { receipt: { id: id(1), status: "accepted", seq: 1 } },
      { token: expect.any(String) },
    ]);
    expect(await all("tideline_finish_all", [])).toEqual([]);
  });

  it("releases a claim that wrote nothing, and settles one that did", async () => {
    const { token } = await claim(1);
    expect(await one(db, "select tideline_release($1, $2) v", [id(1), token])).toBeNull();
    expect((await claim(1)).token).toBeTruthy();
    const second = await claim(2);
    await write([put("a", 2, "two")], { id: id(2), token: second.token });
    expect(await one(db, "select tideline_release($1, $2) v", [id(2), second.token])).toMatchObject(
      {
        status: "accepted",
      },
    );
  });
});

describe("pull", () => {
  const pull = (since: number, epoch: string | null, limit = 500) =>
    one<Record<string, unknown>>(db, "select tideline_pull('a', $1, $2, $3) v", [
      since,
      epoch,
      limit,
    ]);

  it("pages the log and names each row once, at its latest version, in first-change order", async () => {
    await write([put("a", 1, "one")]);
    await write([put("a", 2, "two")]);
    await write([put("a", 1, "uno")]);
    await write([del(2)]);
    const epoch = await one<string>(db, "select epoch v from tideline_counters where scope = 'a'");
    expect(await pull(0, null)).toEqual({
      seq: 4,
      epoch,
      has_more: false,
      reset: false,
      entries: [
        { kind: "note", id: id(1), version: 2, deleted: false },
        { kind: "note", id: id(2), version: 2, deleted: true },
      ],
    });
    // Each row as of the page's end: a later delete waits for the page that holds it.
    expect(await pull(0, null, 2)).toMatchObject({
      seq: 2,
      has_more: true,
      entries: [
        { id: id(1), version: 1, deleted: false },
        { id: id(2), version: 1, deleted: false },
      ],
    });
    expect(await pull(2, epoch, 1)).toMatchObject({
      seq: 3,
      has_more: true,
      entries: [{ id: id(1), version: 2 }],
    });
    expect(await pull(4, epoch)).toMatchObject({ seq: 4, has_more: false, entries: [] });
  });

  it("resets on another epoch, a missing one, or a since past the log", async () => {
    await write([put("a", 1, "one")]);
    const epoch = await one<string>(db, "select epoch v from tideline_counters where scope = 'a'");
    expect(await pull(1, "old")).toMatchObject({ reset: true, seq: 1, entries: [{ id: id(1) }] });
    expect(await pull(1, null)).toMatchObject({ reset: true });
    expect(await pull(9, epoch)).toMatchObject({ reset: true, seq: 1 });
    await db.query("select tideline_bump_epoch('a')");
    expect(await pull(1, epoch)).toMatchObject({ reset: true });
    expect(await pull(0, null)).toMatchObject({ reset: false });
  });

  it("answers an empty scope at seq 0", async () => {
    expect(await pull(0, null)).toMatchObject({ seq: 0, epoch: "empty", entries: [] });
    expect(await one(db, "select tideline_position('a') v")).toEqual({
      scope: "a",
      seq: 0,
      epoch: "empty",
    });
  });
});

// Two connections at once, which PGlite can't give: a real Postgres server at
// TIDELINE_TEST_POSTGRES_URL, where the test makes and drops its own database. Skipped when none answers.
const PG_URL =
  process.env.TIDELINE_TEST_POSTGRES_URL ?? "postgres://postgres@127.0.0.1:5432/postgres";
const pgUp = await (async () => {
  const c = new pg.Client({ connectionString: PG_URL, connectionTimeoutMillis: 1000 });
  try {
    await c.connect();
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => {});
  }
})();

describe.skipIf(!pgUp)("commands on a real Postgres", () => {
  const name = `tideline_test_${Date.now()}`;
  const server = new pg.Client(PG_URL);
  let writer: pg.Client;
  let other: pg.Client;
  beforeAll(async () => {
    await server.connect();
    await server.query(`create database ${name}`);
    const url = new URL(PG_URL);
    url.pathname = `/${name}`;
    writer = new pg.Client(url.toString());
    other = new pg.Client(url.toString());
    await writer.connect();
    await other.connect();
    await writer.query(`
      do $$ begin
        if not exists (select from pg_roles where rolname = 'anon') then create role anon; end if;
        if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
        if not exists (select from pg_roles where rolname = 'service_role') then create role service_role; end if;
      end $$;`);
    await writer.query(sql);
    await writer.query(`
      create table public.notes (id uuid primary key, scope text not null, title text);
      create trigger tideline after insert or update or delete on public.notes
        for each row execute function public.tideline_track('note', 'scope');`);
  }, 30_000);
  afterAll(async () => {
    await writer?.end();
    await other?.end();
    await server.query(`drop database if exists ${name}`);
    await server.end();
  });

  it("never releases a claim whose write commits while the release waits, so a resend replays", async () => {
    const claimOn = async (n: number) =>
      (
        await other.query<{ v: { token?: string; receipt?: unknown } }>(
          "select tideline_claim($1, 'a', '[]', '10 minutes') v",
          [id(n)],
        )
      ).rows[0]!.v;
    const { token } = await claimOn(1);
    await writer.query("begin");
    await writer.query("select set_config('request.headers', $1, true)", [
      JSON.stringify({ "x-tideline-command": JSON.stringify({ id: id(1), token }) }),
    ]);
    await writer.query(`insert into notes values ('${id(1)}', 'a', 'one')`);
    // The write is in, not committed: the release must wait for it, then see it.
    const release = other.query("select tideline_release($1, $2) v", [id(1), token]);
    await new Promise((r) => setTimeout(r, 300));
    await writer.query("commit");
    expect((await release).rows[0].v).toMatchObject({ status: "accepted", seq: 1 });
    expect(await claimOn(1)).toEqual({ receipt: { id: id(1), status: "accepted", seq: 1 } });
  });
});
