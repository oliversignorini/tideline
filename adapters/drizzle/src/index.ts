// The Drizzle adapter on Postgres: the change log and the pull, push and stream routes (docs/protocol.md).
import { and, desc, eq, gt, gte, inArray, max, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";

import type {
  Command,
  ErrorCode,
  PullQuery,
  PullResponse,
  Receipt,
  RowRef,
  Scope,
} from "@tideline/protocol";
import {
  CommandError,
  parsePullQuery,
  parsePush,
  parseStreamQuery,
  protocolMismatch,
} from "@tideline/protocol/server";

import {
  tidelineChanges as changes,
  tidelineCounters as counters,
  tidelineReceipts as receipts,
} from "./schema.ts";

export { CommandError };

// Any Drizzle Postgres driver: node-postgres, Neon, PGlite.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = PgDatabase<PgQueryResultHKT, any, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Tx = PgTransaction<PgQueryResultHKT, any, any>;

type Awaitable<T> = T | Promise<T>;

// The changes each open transaction has recorded, so a row recorded twice in one gets one entry.
const recorded = new WeakMap<Tx, Map<string, { seq: number; version: number }>>();

/**
 * Numbers one change to a row: the scope's next `seq` and the row's next version. Call it in the
 * transaction that writes the row; a delete passes `deleted: true` and is the row's tombstone. A
 * row recorded again in the same transaction keeps its entry (one version per command) and takes
 * the later `deleted`; a row it first logged and then deletes never existed, so it leaves no
 * entry (protocol.md, "Change log"). It locks the scope's counter row until that transaction commits, so `seq`
 * rises in commit order. Run it at READ COMMITTED (Postgres' default): at REPEATABLE READ or
 * SERIALIZABLE, two writers to one scope fail with a serialization error and the host retries.
 */
export async function recordChange(
  tx: Tx,
  change: { scope: Scope; kind: string; id: string; deleted?: boolean },
): Promise<{ seq: number; version: number }> {
  const { scope, kind, id, deleted = false } = change;
  const mine = recorded.get(tx) ?? new Map<string, { seq: number; version: number }>();
  recorded.set(tx, mine);
  const key = JSON.stringify([scope, kind, id]);
  const again = mine.get(key);
  if (again && deleted && again.version === 1) {
    await tx.delete(changes).where(and(eq(changes.scope, scope), eq(changes.seq, again.seq)));
    mine.delete(key);
    return again;
  }
  if (again) {
    await tx
      .update(changes)
      .set({ deleted })
      .where(and(eq(changes.scope, scope), eq(changes.seq, again.seq)));
    return again;
  }
  const [{ seq }] = (await tx
    .insert(counters)
    .values({ scope, lastSeq: 1 })
    .onConflictDoUpdate({ target: counters.scope, set: { lastSeq: sql`${counters.lastSeq} + 1` } })
    .returning({ seq: counters.lastSeq })) as [{ seq: number }];
  const [{ last }] = (await tx
    .select({ last: max(changes.version) })
    .from(changes)
    .where(and(eq(changes.scope, scope), eq(changes.kind, kind), eq(changes.objectId, id)))) as [
    { last: number | null },
  ];
  const version = (last ?? 0) + 1;
  await tx.insert(changes).values({ scope, seq, kind, objectId: id, version, deleted });
  mine.set(key, { seq, version });
  return { seq, version };
}

/** Who may see what changed, or the scope's data was replaced: every client of it starts over (D9). */
export async function bumpEpoch(tx: Tx, scope: Scope): Promise<void> {
  await tx
    .insert(counters)
    .values({ scope })
    .onConflictDoUpdate({ target: counters.scope, set: { epoch: sql`gen_random_uuid()::text` } });
}

/**
 * A host command, run in its own savepoint of the command's transaction. It writes through the
 * host's services (each calling `recordChange` with this `tx`) and throws `CommandError` to refuse;
 * a refusal or any other throw rolls back only its writes.
 */
export type CommandHandler<User> = (
  tx: Tx,
  args: Record<string, unknown>,
  caller: { user: User; scope: Scope },
) => Promise<Record<string, unknown> | void>;

export interface TidelineOptions<User> {
  db: Db;
  /** The host app's sign-in: the caller, or null (or undefined) for 401. */
  authenticate(req: Request): Awaitable<User | null | undefined>;
  /** The host app's scope hook: may this caller read (and so sync) this scope? */
  canRead(user: User, scope: Scope): Awaitable<boolean>;
  /** The host app's write hook, asked once per push. Handlers still decide per row. */
  canWrite(user: User, scope: Scope): Awaitable<boolean>;
  /** The command registry: name → handler. */
  commands: Record<string, CommandHandler<User>>;
  /** The host app's rows of one kind in a scope, by id, as the client sees them. An id it leaves out no longer exists: a tombstone. */
  rows(
    tx: Tx,
    scope: Scope,
    kind: string,
    ids: string[],
  ): Promise<{ id: string; data: Record<string, unknown> }[]>;
}

const EMPTY_EPOCH = "empty";
/** A quiet stream's ping, and how often it re-reads every scope (a write from another process). */
const HEARTBEAT_MS = 15_000;
const fail = (status: number, code: ErrorCode, message: string) =>
  Response.json({ error: { code, message } }, { status });

/** A lost connection, a deadlock or a serialization failure: says nothing about the command. */
function transient(e: unknown): boolean {
  for (let x = e as { code?: unknown; cause?: unknown } | undefined; x; x = x.cause as typeof x)
    if (typeof x.code === "string") return /^(08|40|53|57)/.test(x.code);
  return false;
}

/** Next route handlers for `{base}/pull`, `/push` and `/stream`: mount at `app/<base>/[...path]/route.ts`. */
export function createTideline<User>(options: TidelineOptions<User>) {
  const { db } = options;
  // shortcut: a push pokes only this instance's streams; other writers (the host's own services,
  // bumpEpoch, other instances) reach them at the next heartbeat. Upgrade with LISTEN/NOTIFY or a
  // broker once the Next live-stream question in decisions.md is settled.
  const streams = new Set<(scope: Scope) => void>();
  const poke = (scope: Scope) => streams.forEach((wake) => wake(scope));

  async function pull(q: PullQuery): Promise<PullResponse> {
    const { scope, limit = 500 } = q;
    // One snapshot: the log, the versions and the rows all as of the same moment.
    return db.transaction(
      async (tx) => {
        const [counter] = await tx.select().from(counters).where(eq(counters.scope, scope));
        // A scope nothing has written to yet: no counter row, and nothing to start over from.
        const { epoch } = counter ?? { epoch: EMPTY_EPOCH };
        const asked = q.since ?? 0;
        // Past the log's end: the data was restored to an earlier point.
        const ahead = async () =>
          !(
            await tx
              .select({ seq: changes.seq })
              .from(changes)
              .where(and(eq(changes.scope, scope), gte(changes.seq, asked)))
              .limit(1)
          ).length;
        const reset = asked > 0 && (q.epoch !== epoch || (await ahead()));
        const since = reset ? 0 : asked;
        const entries = await tx
          .select({ seq: changes.seq, kind: changes.kind, id: changes.objectId })
          .from(changes)
          .where(and(eq(changes.scope, scope), gt(changes.seq, since)))
          .orderBy(changes.seq)
          .limit(limit + 1);
        const page = entries.slice(0, limit);
        const seq = page.at(-1)?.seq ?? since;

        // The rows this page names, by kind, in first-change order (a Set as an ordered set).
        const byKind = new Map<string, Set<string>>();
        for (const e of page) byKind.set(e.kind, (byKind.get(e.kind) ?? new Set()).add(e.id));
        const rows: PullResponse["rows"] = [];
        const deleted: PullResponse["deleted"] = [];
        for (const [kind, ids] of byKind) {
          const latest = await tx
            .selectDistinctOn([changes.objectId], {
              id: changes.objectId,
              version: changes.version,
              deleted: changes.deleted,
            })
            .from(changes)
            .where(
              and(
                eq(changes.scope, scope),
                eq(changes.kind, kind),
                inArray(changes.objectId, [...ids]),
              ),
            )
            .orderBy(changes.objectId, desc(changes.seq));
          const versions = new Map(latest.map((e) => [e.id, e]));
          const live = new Map(
            (await options.rows(tx, scope, kind, [...ids])).map((r) => [r.id, r.data]),
          );
          for (const id of ids) {
            const { version, deleted: gone } = versions.get(id)!;
            const data = live.get(id);
            if (gone || !data) deleted.push({ kind, id, version });
            else rows.push({ kind, id, version, data });
          }
        }
        return { scope, seq, epoch, has_more: entries.length > limit, reset, rows, deleted };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /** The based-on rows' current versions when any moved, else null. */
  async function conflicts(tx: Tx, scope: Scope, refs: RowRef[]): Promise<RowRef[] | null> {
    if (!refs.length) return null;
    // Holds the scope's counter lock: every write to the scope takes it in recordChange, so none
    // lands between this check and the commit.
    await tx
      .insert(counters)
      .values({ scope })
      .onConflictDoUpdate({ target: counters.scope, set: { lastSeq: counters.lastSeq } });
    const current = await tx
      .selectDistinctOn([changes.kind, changes.objectId], {
        kind: changes.kind,
        id: changes.objectId,
        version: changes.version,
      })
      .from(changes)
      .where(
        and(
          eq(changes.scope, scope),
          or(...refs.map((r) => and(eq(changes.kind, r.kind), eq(changes.objectId, r.id)))),
        ),
      )
      .orderBy(changes.kind, changes.objectId, desc(changes.seq));
    const at = (r: RowRef) => current.find((c) => c.kind === r.kind && c.id === r.id);
    if (refs.every((r) => at(r)?.version === r.version)) return null;
    return refs.flatMap((r) => at(r) ?? []);
  }

  /** Runs one command in the claim's transaction and answers its receipt. */
  async function execute(tx: Tx, user: User, scope: Scope, c: Command): Promise<Receipt> {
    const handler = Object.hasOwn(options.commands, c.name) ? options.commands[c.name] : undefined;
    if (!handler) return { id: c.id, status: "rejected", code: "unknown_command" };
    const current = await conflicts(tx, scope, c.base_versions ?? []);
    if (current) {
      const message = "Someone changed this first.";
      return {
        id: c.id,
        status: "conflicted",
        code: "version_conflict",
        message,
        result: { current },
      };
    }
    let result: Record<string, unknown> | void;
    try {
      result = await tx.transaction(async (savepoint) => {
        const r = await handler(savepoint, c.args, { user, scope });
        // Fails here, not at the receipt's write, so it is internal_error and its writes roll back.
        JSON.stringify(r);
        return r;
      });
    } catch (e) {
      if (e instanceof CommandError)
        return {
          id: c.id,
          status: e.status,
          code: e.code,
          ...(e.message && { message: e.message }),
        };
      // Fail the push so the client resends it: the receipts before it committed.
      if (transient(e)) throw e;
      // A bug, not the command's fault: a 500 would have the client resend it forever.
      console.error(`tideline command ${c.id} (${c.name}) failed`, e);
      return { id: c.id, status: "rejected", code: "internal_error" };
    }
    // The log's, not the counter's: a created-and-deleted row takes a seq but leaves no entry.
    const [{ seq }] = (await tx
      .select({ seq: max(changes.seq) })
      .from(changes)
      .where(eq(changes.scope, scope))) as [{ seq: number | null }];
    return { id: c.id, status: "accepted", seq: seq ?? 0, ...(result && { result }) };
  }

  /** One command's receipt: its first one if its id was seen, else what running it now does. */
  async function apply(user: User, scope: Scope, c: Command, writable: boolean): Promise<Receipt> {
    const seen = async (q: Db | Tx): Promise<Receipt | undefined> => {
      const [r] = await q.select().from(receipts).where(eq(receipts.commandId, c.id));
      // Never reveal another scope's receipt.
      if (r && r.scope !== scope)
        return { id: c.id, status: "rejected", code: "command_id_in_use" };
      return r?.receipt;
    };
    // Not stored: nothing ran, so it may run once the caller can write.
    if (!writable)
      return (await seen(db)) ?? { id: c.id, status: "rejected", code: "permission_denied" };
    return db.transaction(async (tx) => {
      // skiff's transactional claim: a concurrent replay blocks on the key until this transaction
      // commits (then replays its receipt) or rolls back (then runs itself). Nothing half-claimed.
      const placeholder: Receipt = { id: c.id, status: "rejected", code: "internal_error" };
      const claimed = await tx
        .insert(receipts)
        .values({ commandId: c.id, scope, receipt: placeholder })
        .onConflictDoNothing()
        .returning({ id: receipts.commandId });
      if (claimed.length) {
        const receipt = await execute(tx, user, scope, c);
        await tx.update(receipts).set({ receipt }).where(eq(receipts.commandId, c.id));
        return receipt;
      }
      const replay = await seen(tx);
      // skiff's guard: the claim conflicted but its receipt is gone. A 500, so the client resends.
      if (!replay) throw new Error(`receipt for command ${c.id} just vanished; retry`);
      return replay;
    });
  }

  /** Where `scope` is now, as pull would say it: its last change's `seq`, and its epoch. */
  function position(scope: Scope) {
    // One snapshot, so the pair is one that existed.
    return db.transaction(
      async (tx) => {
        const [{ seq }] = (await tx
          .select({ seq: max(changes.seq) })
          .from(changes)
          .where(eq(changes.scope, scope))) as [{ seq: number | null }];
        const [counter] = await tx
          .select({ epoch: counters.epoch })
          .from(counters)
          .where(eq(counters.scope, scope));
        return { scope, seq: seq ?? 0, epoch: counter?.epoch ?? EMPTY_EPOCH };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  /**
   * The SSE body: one `seq` event per scope on open, then one each time a scope's position moves,
   * and a ping when quiet. A poke carries nothing: the stream reads the log, so a lost one costs
   * at most a heartbeat.
   */
  function stream(scopes: Scope[], signal: AbortSignal): Response {
    const encoder = new TextEncoder();
    let closed = false;
    const poked = new Set<Scope>();
    let wake = () => {};
    const listener = (scope: Scope) => {
      if (!scopes.includes(scope)) return;
      poked.add(scope);
      wake();
    };
    const close = () => {
      closed = true;
      wake();
    };
    signal.addEventListener("abort", close);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (text: string) => controller.enqueue(encoder.encode(text));
        streams.add(listener);
        void (async () => {
          const sent = new Map<Scope, string>();
          let due = scopes;
          let readAllAt = Date.now();
          try {
            // Bytes at once, so a proxy in front sees the stream open.
            write(": connected\n\n");
            while (!closed) {
              for (const scope of due) {
                const now = await position(scope);
                const at = `${now.seq} ${now.epoch}`;
                if (closed || sent.get(scope) === at) continue;
                sent.set(scope, at);
                write(`event: seq\ndata: ${JSON.stringify(now)}\n\n`);
              }
              let timer: ReturnType<typeof setTimeout> | undefined;
              const woke =
                poked.size > 0 ||
                closed ||
                (await new Promise<boolean>((resolve) => {
                  wake = () => resolve(true);
                  timer = setTimeout(() => resolve(false), HEARTBEAT_MS);
                }));
              clearTimeout(timer);
              if (closed) break;
              // A ping, and every scope re-read, once a heartbeat however busy the stream is.
              if (!woke || Date.now() - readAllAt >= HEARTBEAT_MS) {
                write(": ping\n\n");
                due = scopes;
                readAllAt = Date.now();
              } else due = [...poked];
              poked.clear();
            }
          } catch (e) {
            // A failed read ends the stream: the client counts it as down and polls.
            if (!closed) controller.error(e);
          } finally {
            streams.delete(listener);
            signal.removeEventListener("abort", close);
          }
        })();
      },
      cancel: close,
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        // Tells a reverse proxy not to buffer it.
        "x-accel-buffering": "no",
      },
    });
  }

  /** Signs the caller in, or the 401 to send. */
  async function signIn(req: Request): Promise<User | Response> {
    const user = await options.authenticate(req);
    return user == null ? fail(401, "unauthenticated", "Sign in first.") : user;
  }
  const forbidden = () => fail(403, "scope_forbidden", "You can't read this scope.");
  const failed = (route: string, e: unknown) => {
    console.error(`tideline ${route} failed`, e);
    return fail(500, "internal_error", "Something went wrong.");
  };

  async function GET(req: Request): Promise<Response> {
    const mismatch = protocolMismatch(req);
    if (mismatch) return mismatch;
    try {
      const url = new URL(req.url);
      const route = url.pathname.split("/").at(-1);
      if (route !== "pull" && route !== "stream") return new Response(null, { status: 404 });
      const user = await signIn(req);
      if (user instanceof Response) return user;
      if (route === "stream") {
        const scopes = parseStreamQuery(url.searchParams);
        if (!scopes) return fail(400, "invalid_request", "Malformed stream query.");
        for (const scope of scopes) if (!(await options.canRead(user, scope))) return forbidden();
        return stream([...new Set(scopes)], req.signal);
      }
      const query = parsePullQuery(url.searchParams);
      if (!query) return fail(400, "invalid_request", "Malformed pull query.");
      if (!(await options.canRead(user, query.scope))) return forbidden();
      return Response.json(await pull(query));
    } catch (e) {
      return failed("pull or stream", e);
    }
  }

  async function POST(req: Request): Promise<Response> {
    const mismatch = protocolMismatch(req);
    if (mismatch) return mismatch;
    try {
      if (!new URL(req.url).pathname.endsWith("/push")) return new Response(null, { status: 404 });
      const user = await signIn(req);
      if (user instanceof Response) return user;
      const push = await parsePush(req);
      if (push instanceof Response) return push;
      if (!(await options.canRead(user, push.scope))) return forbidden();
      const writable = await options.canWrite(user, push.scope);
      // In order, each in its own transaction: a later command may depend on an earlier one.
      const results: Receipt[] = [];
      for (const c of push.commands) {
        results.push(await apply(user, push.scope, c, writable));
        if (results.at(-1)!.status === "accepted") poke(push.scope);
      }
      return Response.json({ results });
    } catch (e) {
      return failed("push", e);
    }
  }

  return { GET, POST };
}
