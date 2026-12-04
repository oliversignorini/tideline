// The routes on tideline.sql without a Supabase stack: PGlite stands in for PostgREST's `rpc`, one
// transaction per request with its headers in `request.headers`, as PostgREST runs one. The host's
// API layer is two SQL functions its commands call. The live stack: the demo's conformance test.
import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Command, PullResponse, PushResponse, Receipt } from "@tideline/protocol";

import { CommandError, createTideline, ROWS_BATCH, type CommandHandler } from "./index.ts";

const sql = readFileSync(new URL("./tideline.sql", import.meta.url), "utf8");
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

let pg: PGlite;
beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
}, 60_000);
beforeEach(async () => {
  await pg.exec(`
    drop schema public cascade; create schema public;
    do $$ begin
      if not exists (select from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
      if not exists (select from pg_roles where rolname = 'service_role') then create role service_role; end if;
    end $$;
  `);
  await pg.exec(sql);
  await pg.exec(`
    create table public.notes (id uuid primary key, scope text not null, title text);
    create trigger tideline after insert or update or delete on public.notes
      for each row execute function public.tideline_track('note', 'scope');
    create function public.notes_put(p_id uuid, p_scope text, p_title text) returns void
      language sql as $$
        insert into public.notes values (p_id, p_scope, p_title)
          on conflict (id) do update set title = excluded.title, scope = excluded.scope $$;
    create function public.notes_del(p_id uuid) returns void
      language sql as $$ delete from public.notes where id = p_id $$;
  `);
  fault = undefined;
}, 10_000);

/** Fails the next admin call to this function, the way supabase-js reports it. */
let fault: { name: string; error: { code: string; message: string } } | undefined;

/** `rpc` as PostgREST answers it: one transaction, its headers readable by the trigger. */
function client(headers: Record<string, string>, admin = false) {
  return {
    async rpc(name: string, args: Record<string, unknown>) {
      if (admin && fault?.name === name) {
        const { error } = fault;
        fault = undefined;
        return { data: null, error };
      }
      const keys = Object.keys(args);
      const values = keys.map((k) => {
        const v = args[k];
        return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
      });
      try {
        const data = await pg.transaction(async (tx) => {
          await tx.query("select set_config('request.headers', $1, true)", [
            JSON.stringify(headers),
          ]);
          const call = keys.map((k, i) => `${k} => $${i + 1}`).join(", ");
          return (await tx.query<{ v: unknown }>(`select public.${name}(${call}) v`, values))
            .rows[0]!.v;
        });
        return { data, error: null };
      } catch (e) {
        const { code, message } = e as { code: string; message: string };
        return { data: null, error: { code, message } };
      }
    },
  } as unknown as SupabaseClient;
}
const call = async (db: SupabaseClient, name: string, args: Record<string, unknown>) => {
  const { error } = await db.rpc(name, args);
  if (error) throw error;
};
/** A write by someone else: the host's own services, not a command. */
const write = (n: number, title: string | null, scope = "a") =>
  title === null
    ? call(client({}), "notes_del", { p_id: id(n) })
    : call(client({}), "notes_put", { p_id: id(n), p_scope: scope, p_title: title });
const log = async () =>
  (
    await pg.query<{ id: string; version: number; command_id: string | null }>(
      "select object_id as id, version, command_id from tideline_changes order by scope, seq",
    )
  ).rows;

const READS: Record<string, string[]> = { ann: ["a"], cat: ["a"], bob: ["b"] };
const WRITES: Record<string, string[]> = { ann: ["a"], bob: ["b"] };
const batches: number[] = [];
const flaky = new Set<string>();

const commands: Record<string, CommandHandler<string>> = {
  "notes.put": async (db, args, { scope }) => {
    const title = String(args.title);
    if (title === "flaky" && !flaky.has(String(args.id))) {
      flaky.add(String(args.id));
      throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    }
    if (title === "moved") await write(Number(args.n), "theirs");
    await call(db, "notes_put", { p_id: args.id, p_scope: scope, p_title: title });
    if (title === "refused") throw new CommandError("too_rude", "No.");
    if (title === "bug") throw new Error("a host bug");
    if (title === "deadlock")
      throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    if (title === "offline") throw new TypeError("fetch failed");
    return { id: args.id };
  },
  // Writes note a, then note b after someone else moved it.
  "notes.pair": async (db, args, { scope }) => {
    await call(db, "notes_put", { p_id: id(Number(args.a)), p_scope: scope, p_title: "mine" });
    await write(Number(args.b), "theirs");
    await call(db, "notes_put", { p_id: id(Number(args.b)), p_scope: scope, p_title: "mine" });
  },
  "notes.delete": async (db, args) => {
    await call(db, "notes_del", { p_id: args.id });
  },
};

// One instance per test: the stream and the push that pokes it share it.
let tideline: ReturnType<typeof createTideline<string>>;
beforeEach(() => {
  batches.length = 0;
  flaky.clear();
  tideline = createTideline({
    admin: client({}, true),
    authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
    client: (_user, headers) => client(headers),
    canRead: (user, scope) => READS[user]?.includes(scope) ?? false,
    canWrite: (user, scope) => WRITES[user]?.includes(scope) ?? false,
    commands,
    rows: async (_db, scope, kind, ids) => {
      batches.push(ids.length);
      if (kind !== "note") return [];
      const found = await pg.query<{ id: string; title: string }>(
        "select id, title from notes where scope = $1 and id = any($2::uuid[])",
        [scope, ids],
      );
      return found.rows.map((n) => ({ id: n.id, data: { title: n.title } }));
    },
    replayWaitMs: 300,
  });
});

const send = (body: unknown, auth: string | null = "Bearer ann") =>
  tideline.POST(
    new Request("http://app/api/tideline/push", {
      method: "POST",
      headers: auth ? { authorization: auth } : {},
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
const push = async (commands: Command[], auth = "Bearer ann", scope = "a") => {
  const res = await send({ scope, commands }, auth);
  expect(res.status).toBe(200);
  return ((await res.json()) as PushResponse).results;
};
const put = (n: number, title = `n${n}`, base_versions?: Command["base_versions"]) => ({
  id: id(100 + n),
  name: "notes.put",
  args: { id: id(n), title, n },
  ...(base_versions && { base_versions }),
});
const base = (n: number, version: number) => [{ kind: "note", id: id(n), version }];
const error = async (res: Response) => [res.status, (await res.json()).error.code];

describe("push", () => {
  it("runs each command in order and answers its receipt with the scope's seq", async () => {
    expect(await push([put(1), put(2)])).toEqual([
      { id: id(101), status: "accepted", seq: 1, result: { id: id(1) } },
      { id: id(102), status: "accepted", seq: 2, result: { id: id(2) } },
    ]);
    expect(await log()).toMatchObject([{ command_id: id(101) }, { command_id: id(102) }]);
  });

  it("replays a seen command id's first receipt without running it again, in a push or across", async () => {
    const [first] = await push([put(1), put(1, "again")]).then((r) => {
      expect(r[1]).toEqual(r[0]);
      return r;
    });
    expect(await push([put(1, "again")])).toEqual([first]);
    expect(await log()).toHaveLength(1);
  });

  it("stores a host refusal or a bug as the receipt, keeps what it wrote, and runs the rest", async () => {
    const results = await push([put(1, "refused"), put(2, "bug"), put(3)]);
    expect(results).toEqual([
      { id: id(101), status: "rejected", code: "too_rude", message: "No." },
      { id: id(102), status: "rejected", code: "internal_error" },
      { id: id(103), status: "accepted", seq: 3, result: { id: id(3) } },
    ]);
    // Each request is its own transaction (docs/protocol.md, "Commands over several requests").
    expect(await log()).toHaveLength(3);
    expect(await push([put(1)])).toEqual([results[0]]);
  });

  it("conflicts on a stale base version, writing nothing", async () => {
    await write(1, "one");
    await write(1, "uno");
    expect(await push([put(2, "x", base(1, 1))])).toEqual([
      {
        id: id(102),
        status: "conflicted",
        code: "version_conflict",
        message: "Someone changed this first.",
        result: { current: base(1, 2) },
      },
    ]);
    expect(await log()).toHaveLength(2);
    expect((await push([put(3, "y", base(1, 2))]))[0]!.status).toBe("accepted");
  });

  it("conflicts when a base row moves while the command runs", async () => {
    await write(1, "one");
    expect(await push([put(1, "moved", base(1, 1))])).toMatchObject([
      { status: "conflicted", code: "version_conflict", result: { current: base(1, 2) } },
    ]);
    expect(await log()).toMatchObject([{ command_id: null }, { command_id: null }]);
  });

  it("answers internal_error, not a conflict, for a command that fails after moving its own base row", async () => {
    await write(1, "one");
    expect(await push([put(1, "bug", base(1, 1))])).toEqual([
      { id: id(101), status: "rejected", code: "internal_error" },
    ]);
    expect(await log()).toMatchObject([{ version: 1 }, { version: 2, command_id: id(101) }]);
  });

  it("still conflicts when another base row moves mid-command, beside one it moved itself", async () => {
    await write(1, "one");
    await write(2, "two");
    const bases = [...base(1, 1), ...base(2, 1)];
    const pair = { id: id(150), name: "notes.pair", args: { a: 1, b: 2 }, base_versions: bases };
    // Note 1 is at version 2 by its own write; note 2 moved under it.
    expect(await push([pair])).toMatchObject([
      { status: "conflicted", result: { current: [...base(1, 2), ...base(2, 2)] } },
    ]);
  });

  it("fails the push on a transient error and settles the claim from what committed", async () => {
    // Failed before it wrote: the claim is given up, and the resend runs it.
    expect((await send({ scope: "a", commands: [put(1), put(2, "flaky")] })).status).toBe(500);
    expect(await push([put(1), put(2, "flaky")])).toEqual([
      { id: id(101), status: "accepted", seq: 1, result: { id: id(1) } },
      { id: id(102), status: "accepted", seq: 2, result: { id: id(2) } },
    ]);
    // Failed after a write committed: it ran, so the resend replays it.
    for (const [n, title] of [
      [3, "deadlock"],
      [4, "offline"],
    ] as const) {
      expect((await send({ scope: "a", commands: [put(n, title)] })).status).toBe(500);
      expect(await push([put(n, title)])).toEqual([
        { id: id(100 + n), status: "accepted", seq: n },
      ]);
    }
    expect(await log()).toHaveLength(4);
  });

  it("fails the push when tideline's own call fails, and the resend replays what ran", async () => {
    fault = {
      name: "tideline_finish_all",
      error: { code: "", message: "TypeError: fetch failed" },
    };
    expect((await send({ scope: "a", commands: [put(1)] })).status).toBe(500);
    // Its claim is held until it goes stale, then settled from its tagged write.
    expect((await send({ scope: "a", commands: [put(1)] })).status).toBe(500);
    await pg.query("update tideline_receipts set claimed_at = now() - interval '1 hour'");
    expect(await push([put(1)])).toEqual([{ id: id(101), status: "accepted", seq: 1 }]);
    fault = { name: "tideline_claim_all", error: { code: "08006", message: "connection lost" } };
    expect((await send({ scope: "a", commands: [put(2)] })).status).toBe(500);
    expect(await log()).toHaveLength(1);
  });

  it("waits for a concurrent run of the same id, then fails the push if it is still running", async () => {
    await pg.query("select tideline_claim($1, 'a', '[]', '10 minutes')", [id(101)]);
    expect((await send({ scope: "a", commands: [put(1)] })).status).toBe(500);
    expect(await log()).toEqual([]);
  });

  it("rejects an unknown command and goes on", async () => {
    const unknown = { id: id(109), name: "notes.nope", args: {} };
    const [r1, r2] = await push([unknown, put(1)]);
    expect(r1).toEqual({ id: id(109), status: "rejected", code: "unknown_command" });
    expect(r2!.status).toBe("accepted");
  });

  it("denies a reader every command without storing it, but replays a writer's receipt", async () => {
    const denied = { id: id(101), status: "rejected", code: "permission_denied" };
    expect(await push([put(1)], "Bearer cat")).toEqual([denied]);
    const [first] = await push([put(1)]);
    expect(first!.status).toBe("accepted");
    expect(await push([put(1)], "Bearer cat")).toEqual([first]);
  });

  it("rejects an id already used in another scope", async () => {
    await push([put(1)], "Bearer bob", "b");
    const in_use: Receipt = { id: id(101), status: "rejected", code: "command_id_in_use" };
    expect(await push([put(1)])).toEqual([in_use]);
    expect(await push([put(1)], "Bearer cat")).toEqual([in_use]);
  });

  it("answers 401, 403, 400, 404 and 413 in the protocol's shape", async () => {
    const body = (scope: string, commands: unknown[]) => ({ scope, commands });
    expect(await error(await send(body("a", [put(1)]), null))).toEqual([401, "unauthenticated"]);
    expect(await error(await send(body("a", [put(1)]), "Bearer bob"))).toEqual([
      403,
      "scope_forbidden",
    ]);
    expect(await error(await send("{"))).toEqual([400, "invalid_request"]);
    expect(await error(await send(body("a", [{ id: id(1), args: {} }])))).toEqual([
      400,
      "invalid_request",
    ]);
    const many = Array.from({ length: 201 }, (_, n) => put(n));
    expect(await error(await send(body("a", many)))).toEqual([413, "batch_too_large"]);
    const other = await tideline.POST(
      new Request("http://app/api/tideline/nope", { method: "POST" }),
    );
    expect(other.status).toBe(404);
  });
});

describe("pull", () => {
  const get = (query: string, auth: string | null = "Bearer ann") =>
    tideline.GET(
      new Request(`http://app/api/tideline/pull?${query}`, {
        headers: auth ? { authorization: auth } : {},
      }),
    );
  const pull = async (query: string) => {
    const res = await get(query);
    expect(res.status).toBe(200);
    return (await res.json()) as PullResponse;
  };

  it("bootstraps an empty scope at seq 0", async () => {
    expect(await pull("scope=a")).toEqual({
      scope: "a",
      seq: 0,
      epoch: "empty",
      has_more: false,
      reset: false,
      rows: [],
      deleted: [],
    });
  });

  it("returns each changed row once at its current version, and tombstones", async () => {
    await write(1, "one");
    await write(2, "two");
    await write(1, "uno");
    await write(2, null);
    await write(3, "elsewhere", "b");
    const page = await pull("scope=a");
    expect(page.seq).toBe(4);
    expect(page.rows).toEqual([{ kind: "note", id: id(1), version: 2, data: { title: "uno" } }]);
    expect(page.deleted).toEqual([{ kind: "note", id: id(2), version: 2 }]);
  });

  it("tombstones a row the host's rows hook leaves out", async () => {
    await write(1, "one");
    await pg.query("alter table notes disable trigger tideline");
    await pg.query("update notes set scope = 'hidden'");
    expect((await pull("scope=a")).deleted).toEqual([{ kind: "note", id: id(1), version: 1 }]);
  });

  it("pages by limit and asks the rows hook in batches", async () => {
    for (let n = 1; n <= ROWS_BATCH + 1; n++) await write(n, `n${n}`);
    const all = await pull("scope=a");
    expect(all.rows).toHaveLength(ROWS_BATCH + 1);
    expect(batches).toEqual([ROWS_BATCH, 1]);
    const first = await pull(`scope=a&since=1&epoch=${all.epoch}&limit=1`);
    expect(first).toMatchObject({ seq: 2, has_more: true, reset: false });
    expect(first.rows.map((r) => r.id)).toEqual([id(2)]);
  });

  it("resets on a stale or missing epoch, a since past the log, or a bumped epoch", async () => {
    await write(1, "one");
    await write(2, "two");
    const { epoch } = await pull("scope=a");
    for (const q of [`since=1&epoch=stale`, `since=1`, `since=9&epoch=${epoch}`]) {
      expect(await pull(`scope=a&${q}`)).toMatchObject({ reset: true, seq: 2, epoch });
    }
    await tideline.bumpEpoch("a");
    const bumped = await pull(`scope=a&since=2&epoch=${epoch}`);
    expect(bumped.reset).toBe(true);
    expect(bumped.epoch).not.toBe(epoch);
  });

  it("answers 401, 403, 400 and 404 in the protocol's shape", async () => {
    expect(await error(await get("scope=a", null))).toEqual([401, "unauthenticated"]);
    expect(await error(await get("scope=b"))).toEqual([403, "scope_forbidden"]);
    expect(await error(await get("scope=a&since=x"))).toEqual([400, "invalid_request"]);
    const other = await tideline.GET(new Request("http://app/api/tideline/nope"));
    expect(other.status).toBe(404);
  });

  it("answers 426 protocol_mismatch to another protocol version, and reads none as 1", async () => {
    const headers = { authorization: "Bearer ann", "tideline-protocol": "2" };
    const res = await tideline.GET(
      new Request("http://app/api/tideline/pull?scope=a", { headers }),
    );
    expect(res.status).toBe(426);
    expect((await res.json()).error).toMatchObject({ code: "protocol_mismatch", supported: [1] });
    expect((await get("scope=a")).status).toBe(200);
  });

  it("answers 426 to another protocol version on a route that never signs in", async () => {
    const headers = { "tideline-protocol": "2" };
    const url = "http://app/api/tideline/nope";
    for (const res of [
      await tideline.GET(new Request(url, { headers })),
      await tideline.POST(new Request(url, { method: "POST", headers })),
    ]) {
      expect(res.status).toBe(426);
      expect((await res.json()).error.code).toBe("protocol_mismatch");
    }
  });

  it("answers 500 when tideline's own call fails", async () => {
    fault = { name: "tideline_pull", error: { code: "08006", message: "connection lost" } };
    expect(await error(await get("scope=a"))).toEqual([500, "internal_error"]);
  });
});

describe("stream", () => {
  const open = (query: string, auth = "Bearer ann") =>
    tideline.GET(
      new Request(`http://app/api/tideline/stream?${query}`, { headers: { authorization: auth } }),
    );

  /** Each `seq` event's data. */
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
    await write(1, "one");
    const res = await open("scope=a");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const seen = events(res);
    const first = (await seen.next()).value;
    expect(first).toMatchObject({ scope: "a", seq: 1 });
    await push([put(2)]);
    expect((await seen.next()).value).toEqual({ ...first, seq: 2 });
    await seen.return(undefined);
  });

  it("answers 401, 403 and 400 before opening", async () => {
    expect(await error(await open("scope=a", ""))).toEqual([401, "unauthenticated"]);
    expect(await error(await open("scope=b"))).toEqual([403, "scope_forbidden"]);
    expect(await error(await open(""))).toEqual([400, "invalid_request"]);
  });
});
