// The Drizzle adapter on Postgres: the change log and the pull route (docs/protocol.md, "Pull"). Push and stream: #22.
import { and, desc, eq, gt, gte, inArray, max, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";

import type { ErrorCode, PullQuery, PullResponse, Scope } from "@tideline/protocol";
import { parsePullQuery } from "@tideline/protocol/server";

import { tidelineChanges as changes, tidelineCounters as counters } from "./schema.ts";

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
 * the later `deleted`. It locks the scope's counter row until that transaction commits, so `seq`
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

export interface TidelineOptions<User> {
  db: Db;
  /** The host app's sign-in: the caller, or null (or undefined) for 401. */
  authenticate(req: Request): Awaitable<User | null | undefined>;
  /** The host app's scope hook: may this caller read (and so sync) this scope? */
  canRead(user: User, scope: Scope): Awaitable<boolean>;
  /** The host app's rows of one kind in a scope, by id, as the client sees them. An id it leaves out no longer exists: a tombstone. */
  rows(
    tx: Tx,
    scope: Scope,
    kind: string,
    ids: string[],
  ): Promise<{ id: string; data: Record<string, unknown> }[]>;
}

const EMPTY_EPOCH = "empty";
const fail = (status: number, code: ErrorCode, message: string) =>
  Response.json({ error: { code, message } }, { status });

/** Next route handlers for `{base}/pull`: mount at `app/<base>/[...path]/route.ts`. */
export function createTideline<User>(options: TidelineOptions<User>) {
  const { db } = options;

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

  async function GET(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/pull")) return new Response(null, { status: 404 });
      const user = await options.authenticate(req);
      if (user == null) return fail(401, "unauthenticated", "Sign in first.");
      const query = parsePullQuery(url.searchParams);
      if (!query) return fail(400, "invalid_request", "Malformed pull query.");
      if (!(await options.canRead(user, query.scope)))
        return fail(403, "scope_forbidden", "You can't read this scope.");
      return Response.json(await pull(query));
    } catch (e) {
      console.error("tideline pull failed", e);
      return fail(500, "internal_error", "Something went wrong.");
    }
  }

  return { GET };
}
