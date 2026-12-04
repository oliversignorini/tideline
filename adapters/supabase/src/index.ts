// The Supabase adapter: the pull, push and stream routes (docs/protocol.md) over supabase-js. The
// change log is tideline.sql's trigger; commands run the host's own API layer with the caller's client.
import type { SupabaseClient } from "@supabase/supabase-js";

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

export { CommandError };

type Awaitable<T> = T | Promise<T>;

/**
 * A host command. It writes through the host's services with `db`, the caller's own client
 * carrying the command's claim, and throws `CommandError` to refuse. Each request `db` makes is
 * its own transaction, so a command is atomic only when it writes in one request (one insert,
 * one update, one RPC); a refusal after an earlier write leaves that write in. Its base versions
 * are checked atomically with each write it makes; one that writes nothing is checked only
 * before it runs. The full rules: docs/protocol.md, "Commands over several requests".
 */
export type CommandHandler<User> = (
  db: SupabaseClient,
  args: Record<string, unknown>,
  caller: { user: User; scope: Scope },
) => Promise<Record<string, unknown> | void>;

export interface TidelineOptions<User> {
  /** A service-role client. tideline uses it only for its own tables, through tideline.sql's functions. */
  admin: SupabaseClient;
  /** The host app's sign-in: the caller, or null (or undefined) for 401. */
  authenticate(req: Request): Awaitable<User | null | undefined>;
  /** The caller's own client (their JWT, so RLS applies), sending `headers` on every request. */
  client(user: User, headers: Record<string, string>): SupabaseClient;
  /** The host app's scope hook: may this caller read (and so sync) this scope? */
  canRead(user: User, scope: Scope): Awaitable<boolean>;
  /** The host app's write hook, asked once per push. Handlers still decide per row. */
  canWrite(user: User, scope: Scope): Awaitable<boolean>;
  /** The command registry: name → handler. */
  commands: Record<string, CommandHandler<User>>;
  /**
   * The host app's rows of one kind in a scope, by id, as the client sees them. An id it leaves
   * out no longer exists: a tombstone. At most `ROWS_BATCH` ids a call, so `.in("id", ids)` fits
   * in PostgREST's URL.
   */
  rows(
    db: SupabaseClient,
    scope: Scope,
    kind: string,
    ids: string[],
  ): Promise<{ id: string; data: Record<string, unknown> }[]>;
  /** How long a push waits for another request running the same command id. */
  replayWaitMs?: number;
}

/** A quiet stream's ping, and how often it re-reads every scope (a write from another process). */
const HEARTBEAT_MS = 15_000;
/** Ids per `rows` call: 100 uuids is about 3.7 kB of query string. */
export const ROWS_BATCH = 100;
const fail = (status: number, code: ErrorCode, message: string) =>
  Response.json({ error: { code, message } }, { status });

/** A lost connection, a deadlock, a serialization failure or a lost claim: says nothing about the command. */
function transient(e: unknown): boolean {
  type Failure = { code?: unknown; message?: unknown; cause?: unknown };
  for (let x = e as Failure | undefined; x; x = x.cause as Failure | undefined) {
    if (typeof x.code === "string" && /^(08|40|53|57|PT503)/.test(x.code)) return true;
    // fetch's own failure, thrown, or as postgrest-js reports it (no code): no answer came back.
    if ((x instanceof TypeError || x.code === "") && /fetch/i.test(String(x.message))) return true;
  }
  return false;
}

/** Route handlers for `{base}/pull`, `/push` and `/stream`: in Next, `app/<base>/[...path]/route.ts`. */
export function createTideline<User>(options: TidelineOptions<User>) {
  const { admin, replayWaitMs = 10_000 } = options;
  async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await admin.rpc(name, args);
    if (error) throw Object.assign(new Error(`${name}: ${error.message}`), { cause: error });
    return data as T;
  }
  // shortcut: a push pokes only this instance's streams; other writers (the host's own services,
  // bumpEpoch, other instances) reach them at the next heartbeat. Upgrade with a Realtime
  // broadcast from the counters table when a product needs it sooner.
  const streams = new Set<(scope: Scope) => void>();
  const poke = (scope: Scope) => streams.forEach((wake) => wake(scope));

  async function pull(user: User, q: PullQuery): Promise<PullResponse> {
    const { scope, limit = 500 } = q;
    const page = await rpc<{
      seq: number;
      epoch: string;
      has_more: boolean;
      reset: boolean;
      entries: { kind: string; id: string; version: number; deleted: boolean }[];
    }>("tideline_pull", {
      p_scope: scope,
      p_since: q.since ?? 0,
      p_epoch: q.epoch ?? null,
      p_limit: limit,
    });
    // Read after the log, so a row's data is never older than the version it is sent with; a
    // newer one costs at most a spurious conflict until the next pull brings its version.
    const db = options.client(user, {});
    const byKind = new Map<string, string[]>();
    for (const e of page.entries) {
      if (e.deleted) continue;
      if (!byKind.has(e.kind)) byKind.set(e.kind, []);
      byKind.get(e.kind)!.push(e.id);
    }
    const live = new Map<string, Record<string, unknown>>();
    for (const [kind, ids] of byKind)
      for (let i = 0; i < ids.length; i += ROWS_BATCH)
        for (const r of await options.rows(db, scope, kind, ids.slice(i, i + ROWS_BATCH)))
          live.set(JSON.stringify([kind, r.id]), r.data);
    const rows: PullResponse["rows"] = [];
    const deleted: PullResponse["deleted"] = [];
    for (const { kind, id, version, deleted: gone } of page.entries) {
      const data = gone ? undefined : live.get(JSON.stringify([kind, id]));
      if (data) rows.push({ kind, id, version, data });
      else deleted.push({ kind, id, version });
    }
    const { seq, epoch, has_more, reset } = page;
    return { scope, seq, epoch, has_more, reset, rows, deleted };
  }

  /** The based-on rows' current versions when any moved (other than by `command`, as the trigger counts it), else null. */
  async function conflicts(
    scope: Scope,
    refs: RowRef[],
    command: string | null = null,
  ): Promise<RowRef[] | null> {
    if (!refs.length) return null;
    const current = await rpc<(RowRef & { mine: boolean })[]>("tideline_versions", {
      p_scope: scope,
      p_refs: refs,
      p_command: command,
    });
    const at = (r: RowRef) => current.find((c) => c.kind === r.kind && c.id === r.id);
    const moved = refs.some((r) => at(r)?.version !== r.version && !at(r)?.mine);
    return moved ? current.map(({ kind, id, version }) => ({ kind, id, version })) : null;
  }
  const conflicted = (c: Command, current: RowRef[]): Receipt => ({
    id: c.id,
    status: "conflicted",
    code: "version_conflict",
    message: "Someone changed this first.",
    result: { current },
  });

  /** Runs a claimed command and answers the receipt to settle its claim with (`seq` is the database's). */
  async function execute(user: User, scope: Scope, c: Command, token: string) {
    const handler = Object.hasOwn(options.commands, c.name) ? options.commands[c.name] : undefined;
    if (!handler) return { id: c.id, status: "rejected", code: "unknown_command" } as const;
    const refs = c.base_versions ?? [];
    const before = await conflicts(scope, refs);
    if (before) return conflicted(c, before);
    // The trigger checks the claim, and the base versions stored with it, atomically with each write.
    const db = options.client(user, { "x-tideline-command": JSON.stringify({ id: c.id, token }) });
    try {
      const result = await handler(db, c.args, { user, scope });
      // Fails here, not at the receipt's write, so it is internal_error.
      JSON.stringify(result);
      return { status: "accepted", ...(result && { result }) } as const;
    } catch (e) {
      if (e instanceof CommandError)
        return {
          id: c.id,
          status: e.status,
          code: e.code,
          ...(e.message && { message: e.message }),
        };
      // The trigger refused a write: a base row moved after the first check, by someone else.
      const after = await conflicts(scope, refs, c.id);
      if (after) return conflicted(c, after);
      if (transient(e)) throw e;
      // A bug, not the command's fault: a 500 would have the client resend it forever.
      console.error(`tideline command ${c.id} (${c.name}) failed`, e);
      return { id: c.id, status: "rejected", code: "internal_error" } as const;
    }
  }

  type Claim = { token?: string; receipt?: Receipt; running?: true };
  const claimAll = (commands: Command[], scope: Scope) =>
    rpc<Claim[]>("tideline_claim_all", {
      p_commands: commands.map((c) => ({ id: c.id, base_versions: c.base_versions ?? [] })),
      p_scope: scope,
    });

  /**
   * A push's receipts, in order: each command's first one if its id was seen, else what running it
   * now does. Claims are taken for the whole push in one request and settled in one more, so a
   * command costs its own writes and little else.
   */
  async function run(user: User, scope: Scope, commands: Command[]): Promise<Receipt[]> {
    // An id sent twice in one push runs once; the second gets the first's receipt.
    const unique = [...new Map(commands.map((c) => [c.id, c])).values()];
    const claims = new Map(
      (await claimAll(unique, scope)).map((claim, i) => [unique[i]!.id, claim]),
    );
    const answered = new Map<string, Receipt>();
    const ran: { command: string; token: string; receipt: Awaited<ReturnType<typeof execute>> }[] =
      [];
    try {
      for (const c of commands) {
        if (answered.has(c.id) || ran.some((r) => r.command === c.id)) continue;
        let claim = claims.get(c.id)!;
        // A concurrent request running this id: wait for its receipt.
        for (const deadline = Date.now() + replayWaitMs; claim.running;) {
          if (Date.now() > deadline) throw new Error(`command ${c.id} is still running; retry`);
          await new Promise((r) => setTimeout(r, 100));
          [claim] = (await claimAll([c], scope)) as [Claim];
          claims.set(c.id, claim);
        }
        if (claim.receipt) answered.set(c.id, claim.receipt);
        else
          ran.push({
            command: c.id,
            token: claim.token!,
            receipt: await execute(user, scope, c, claim.token!),
          });
      }
    } catch (e) {
      // The commands that ran keep their receipts; the rest of the held claims are settled if a
      // write committed, else given up so the resent push runs them.
      await rpc("tideline_finish_all", { p_settle: ran });
      const held = unique.flatMap(({ id }) => {
        const token = claims.get(id)?.token;
        return token && !ran.some((r) => r.command === id) ? [{ command: id, token }] : [];
      });
      await rpc("tideline_release_all", { p_claims: held });
      throw e;
    }
    const settled = await rpc<(Receipt | null)[]>("tideline_finish_all", { p_settle: ran });
    ran.forEach((r, i) => {
      // Taken over as stale while it ran: a 500, so the client resends and gets the receipt.
      if (!settled[i]) throw new Error(`command ${r.command} lost its claim; retry`);
      answered.set(r.command, settled[i]);
    });
    return commands.map((c) => answered.get(c.id)!);
  }

  /** A read-only caller's receipts: replays only. Not stored: nothing ran, so it may run once the caller can write. */
  const refuse = (scope: Scope, commands: Command[]) =>
    Promise.all(
      commands.map(
        async (c): Promise<Receipt> =>
          (await rpc<Receipt | null>("tideline_receipt", { p_command: c.id, p_scope: scope })) ?? {
            id: c.id,
            status: "rejected",
            code: "permission_denied",
          },
      ),
    );

  /** Where `scope` is now, as pull would say it: its last change's `seq`, and its epoch. */
  const position = (scope: Scope) =>
    rpc<{ scope: Scope; seq: number; epoch: string }>("tideline_position", { p_scope: scope });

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
  async function signIn(req: Request): Promise<{ user: User } | Response> {
    const user = await options.authenticate(req);
    return user == null ? fail(401, "unauthenticated", "Sign in first.") : { user };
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
      const caller = await signIn(req);
      if (caller instanceof Response) return caller;
      const { user } = caller;
      if (route === "stream") {
        const scopes = parseStreamQuery(url.searchParams);
        if (!scopes) return fail(400, "invalid_request", "Malformed stream query.");
        for (const scope of scopes) if (!(await options.canRead(user, scope))) return forbidden();
        return stream([...new Set(scopes)], req.signal);
      }
      const query = parsePullQuery(url.searchParams);
      if (!query) return fail(400, "invalid_request", "Malformed pull query.");
      if (!(await options.canRead(user, query.scope))) return forbidden();
      return Response.json(await pull(user, query));
    } catch (e) {
      return failed("pull or stream", e);
    }
  }

  async function POST(req: Request): Promise<Response> {
    const mismatch = protocolMismatch(req);
    if (mismatch) return mismatch;
    try {
      if (!new URL(req.url).pathname.endsWith("/push")) return new Response(null, { status: 404 });
      const caller = await signIn(req);
      if (caller instanceof Response) return caller;
      const { user } = caller;
      const push = await parsePush(req);
      if (push instanceof Response) return push;
      if (!(await options.canRead(user, push.scope))) return forbidden();
      // In order: a later command may depend on an earlier one.
      const results = (await options.canWrite(user, push.scope))
        ? await run(user, push.scope, push.commands)
        : await refuse(push.scope, push.commands);
      if (results.some((r) => r.status === "accepted")) poke(push.scope);
      return Response.json({ results });
    } catch (e) {
      return failed("push", e);
    }
  }

  /** Who may see what changed, or the scope's data was replaced: every client of it starts over (D9). */
  const bumpEpoch = (scope: Scope) => rpc<void>("tideline_bump_epoch", { p_scope: scope });

  return { GET, POST, bumpEpoch };
}
