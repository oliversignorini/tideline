// The reference server: docs/protocol.md in memory, for the browser core's tests and the conformance suite (D15).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable, pipeline } from "node:stream";

import { Ajv2020 } from "ajv/dist/2020.js";

import type {
  Command,
  ErrorCode,
  FetchRequest,
  FetchResponse,
  PullQuery,
  PullResponse,
  PushRequest,
  Receipt,
  Row,
  RowRef,
  Scope,
  StreamEvent,
} from "./index.ts";
import {
  MAX_PULL_LIMIT,
  MAX_PUSH_BYTES,
  MAX_PUSH_COMMANDS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  schema,
} from "./index.ts";

/** Thrown by a command handler to answer `rejected` (or `conflicted`) with the host app's own code. */
export class CommandError extends Error {
  readonly code: string;
  readonly status: "rejected" | "conflicted";
  constructor(code: string, message?: string, status: "rejected" | "conflicted" = "rejected") {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** One command's transaction: reads see its own writes; nothing lands unless the handler returns. */
export interface Tx {
  user: string;
  scope: Scope;
  /** get, put and delete of a row the caller may not see reject the command with `permission_denied`. */
  get(kind: string, id: string): { version: number; data: Record<string, unknown> } | undefined;
  put(kind: string, id: string, data: Record<string, unknown>): void;
  delete(kind: string, id: string): void;
  /**
   * This command changes whether `user` may see the row, beyond what its writes show: logs a
   * visibility entry for that user alone. Needed when a row stops being visible to them.
   */
  visibilityChanged(user: string, kind: string, id: string): void;
}

export type CommandHandler = (
  tx: Tx,
  args: Record<string, unknown>,
) => Record<string, unknown> | void;

export interface ReferenceServerOptions {
  /** The host app's sign-in: the caller, or null for 401. */
  authenticate(req: Request): string | null;
  /** The host app's scope hook: may this caller read (and so sync) this scope? */
  canRead(user: string, scope: Scope): boolean;
  /** The host app's write hook: may this caller push commands to this scope? Handlers still check rows. */
  canWrite(user: string, scope: Scope): boolean;
  /**
   * The host app's row hook: may this caller see this row? A deleted row is asked as it was last.
   * Leave it out and every reader of a scope sees every row.
   */
  canSee?(user: string, scope: Scope, row: Row): boolean;
  /**
   * The windows a client may hold a kind by (docs/protocol.md, "Partial pull"), by kind then
   * name: whether a row the caller may see is in the window now.
   */
  windows?: Record<string, Record<string, (user: string, row: Row) => boolean>>;
  commands: Record<string, CommandHandler>;
}

/** What `snapshot` captures and `restore` puts back: one scope's rows, change log, receipts and epoch. */
export interface ScopeSnapshot {
  epoch: string;
  /** The scope's position: the last seq handed out. */
  seq: number;
  /** The highest seq pruned (`pruneTombstones`): a client behind it resets. */
  horizon: number;
  /** The scope's seq when the last prune renumbered the log: cursors at or below it predate it. */
  renumbered: number;
  /** In seq order, one entry per row, plus one per row and user for visibility entries. */
  log: LogEntry[];
  rows: Map<string, StoredRow>;
  /** By command id. Kept with the rows, so a restore forgets the commands it undoes. */
  receipts: Map<string, Receipt>;
}

/** A change log entry. `for`: a visibility entry, named to that user's pulls alone. */
export interface LogEntry extends RowRef {
  seq: number;
  /** The seq the row was first logged at: whether a client could hold it (D19). */
  born: number;
  /** Renumbered by the last prune: the seq it had, which a cursor at or past it already holds. */
  prev?: number;
  /** The row's `born` before the last prune, for a cursor from before it. */
  prevBorn?: number;
  for?: string;
}

interface StoredRow extends RowRef {
  /** null: a tombstone. */
  data: Record<string, unknown> | null;
  /** A tombstone's data before the delete, for the row hook. */
  last?: Record<string, unknown>;
}

export interface ReferenceServer {
  handle(req: Request): Promise<Response>;
  /** Who may see what changed, or the data was replaced: every client of the scope starts over. */
  bumpEpoch(scope: Scope): void;
  /** The host changed whether `user` may see these rows (a grant): logs a visibility entry for each. */
  visibilityChanged(scope: Scope, user: string, rows: { kind: string; id: string }[]): void;
  /**
   * The host's retention job: drops every tombstone and visibility entry logged so far, and moves
   * the rest past the scope's seq. A client whose `since` is below the last one dropped resets.
   */
  pruneTombstones(scope: Scope): void;
  snapshot(scope: Scope): ScopeSnapshot;
  /**
   * Put a scope back as it was, under a new epoch, as protocol.md says a restore must.
   * `keepEpoch` keeps the snapshot's epoch, for tests only (the `since` past last `seq` reset).
   */
  restore(scope: Scope, snapshot: ScopeSnapshot, options?: { keepEpoch?: boolean }): void;
  listen(port: number): Promise<{ url: string; close(): Promise<void> }>;
}

const PING_MS = 30_000;

interface StreamSub {
  scopes: Set<Scope>;
  send(scope: Scope): void;
  /** Drops the sub and stops its pings. */
  close(): void;
}

const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(schema);
const validator = (def: string) => ajv.getSchema(`${schema.$id}#/$defs/${def}`)!;
const isPullQuery = validator("PullQuery");
const isPushRequest = validator("PushRequest");
const isFetchRequest = validator("FetchRequest");
const isScope = validator("Scope");

/**
 * The `426 protocol_mismatch` to send when the request's protocol version isn't this server's,
 * or null. A request without the header is read as version 1. Adapters share it.
 */
export function protocolMismatch(req: Request): Response | null {
  if ((req.headers.get(PROTOCOL_HEADER) ?? "1") === `${PROTOCOL_VERSION}`) return null;
  const message = `This server speaks tideline protocol ${PROTOCOL_VERSION}: update the app.`;
  return Response.json(
    { error: { code: "protocol_mismatch", message, supported: [PROTOCOL_VERSION] } },
    { status: 426 },
  );
}

/** A pull's query string as a `PullQuery`, `limit` capped; null when malformed. Adapters share it. */
export function parsePullQuery(params: URLSearchParams): PullQuery | null {
  const q: Record<string, unknown> = {};
  for (const [k, v] of params)
    q[k] =
      (k === "since" || k === "limit") && /^\d+$/.test(v)
        ? Number(v)
        : k === "kinds" || k === "windows"
          ? v.split(",").filter(Boolean)
          : v;
  if (typeof q.limit === "number") q.limit = Math.min(q.limit, MAX_PULL_LIMIT);
  return isPullQuery(q) ? (q as unknown as PullQuery) : null;
}

/** A stream's scopes; null when there are none or one is malformed. Adapters share it. */
export function parseStreamQuery(params: URLSearchParams): Scope[] | null {
  const scopes = params.getAll("scope");
  return scopes.length && scopes.every((s) => isScope(s)) ? scopes : null;
}

/**
 * A push's body as a `PushRequest`, or the error response to send: `413` past the limits, `400`
 * when malformed. Adapters share it.
 */
export async function parsePush(req: Request): Promise<PushRequest | Response> {
  const tooLarge = (what: string) => fail(413, "batch_too_large", `At most ${what} per push.`);
  const text = await readBody(req);
  if (text === null) return tooLarge(`${MAX_PUSH_BYTES} bytes`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, "invalid_request", "Malformed push body.");
  }
  const commands = (body as { commands?: unknown })?.commands;
  if (Array.isArray(commands) && commands.length > MAX_PUSH_COMMANDS)
    return tooLarge(`${MAX_PUSH_COMMANDS} commands`);
  return isPushRequest(body)
    ? (body as PushRequest)
    : fail(400, "invalid_request", "Malformed push body.");
}

/** A fetch's body as a `FetchRequest`, or the `400` to send. Adapters share it. */
export async function parseFetch(req: Request): Promise<FetchRequest | Response> {
  const invalid = () => fail(400, "invalid_request", "Malformed fetch body.");
  const text = await readBody(req);
  if (text === null) return invalid();
  try {
    const body: unknown = JSON.parse(text);
    return isFetchRequest(body) ? (body as FetchRequest) : invalid();
  } catch {
    return invalid();
  }
}

/** How much of a too-large body is read and dropped before its connection is given up on. */
const MAX_DRAIN_BYTES = 16 * MAX_PUSH_BYTES;

/**
 * The body as text, or null when it passes MAX_PUSH_BYTES. Past the limit the rest is read and
 * dropped, never kept, up to MAX_DRAIN_BYTES: an unread body leaves a kept-alive connection
 * unusable, and the next request on it fails.
 */
async function readBody(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (declared > MAX_DRAIN_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  for (let r = await reader?.read(); r && !r.done; r = await reader!.read()) {
    if ((size += r.value.byteLength) > MAX_DRAIN_BYTES) return null;
    if (size <= MAX_PUSH_BYTES) chunks.push(r.value);
  }
  return size > MAX_PUSH_BYTES || declared > MAX_PUSH_BYTES
    ? null
    : Buffer.concat(chunks).toString("utf8");
}

/** Thrown inside a transaction that touches a row its caller may not see. */
const UNSEEN = new CommandError("permission_denied");
/** Denials of unseen rows, which are never stored as receipts. */
const unstored = new WeakSet<Receipt>();

const key = (kind: string, id: string) => `${kind}:${id}`;
const fail = (status: number, code: ErrorCode, message: string) =>
  Response.json({ error: { code, message } }, { status });

export function createReferenceServer(options: ReferenceServerOptions): ReferenceServer {
  const sees = (user: string, scope: Scope, { kind, id, version, data, last }: StoredRow) =>
    options.canSee?.(user, scope, { kind, id, version, data: data ?? last ?? {} }) ?? true;
  const scopes = new Map<Scope, ScopeSnapshot>();
  // Outside the snapshot, so a restore never hands out an epoch a client already saw.
  const epochCounts = new Map<Scope, number>();
  const streams = new Set<StreamSub>();

  const nextEpoch = (scope: Scope) => {
    const n = (epochCounts.get(scope) ?? 0) + 1;
    epochCounts.set(scope, n);
    return `e${n}`;
  };
  const state = (scope: Scope) => {
    let s = scopes.get(scope);
    if (!s)
      scopes.set(
        scope,
        (s = {
          epoch: nextEpoch(scope),
          seq: 0,
          horizon: 0,
          renumbered: 0,
          log: [],
          rows: new Map(),
          receipts: new Map(),
        }),
      );
    return s;
  };
  const position = (scope: Scope): StreamEvent => {
    const s = state(scope);
    return { scope, seq: s.seq, epoch: s.epoch };
  };
  const moved = (scope: Scope) => {
    for (const stream of streams) {
      if (!stream.scopes.has(scope)) continue;
      // A stream that can no longer be written to is dropped; it never fails the write that moved it.
      try {
        stream.send(scope);
      } catch {
        stream.close();
      }
    }
  };

  function pull(user: string, q: PullQuery): PullResponse {
    const s = state(q.scope);
    const asked = q.since ?? 0;
    const reset = asked > 0 && (q.epoch !== s.epoch || asked > s.seq || asked < s.horizon);
    const since = reset ? 0 : asked;
    // A cursor from before the last prune already holds every renumbered entry whose old seq it
    // had passed. Renumbering kept their order, so they are a prefix: read from its end.
    let from = since;
    if (since > 0 && since <= s.renumbered) {
      from = s.renumbered;
      for (const e of s.log) if (e.prev !== undefined && e.prev <= since) from = e.seq;
    }
    const start = s.log.findIndex((e) => e.seq > from);
    const after = start < 0 ? [] : s.log.slice(start);
    const page = after.slice(0, q.limit ?? 500);
    const has_more = after.length > page.length;
    // Nothing left past the page: the caller has seen the scope to its position.
    const seq = has_more ? (page.at(-1)?.seq ?? since) : s.seq;
    // Each row the page names, and whether a visibility entry names it to this caller.
    const named = new Map<string, boolean>();
    // A partial pull: kinds held whole, and each windowed kind's windows.
    const partial = q.kinds !== undefined || q.windows !== undefined;
    const whole = new Set(q.kinds);
    const windowed = new Map<string, string[]>();
    for (const w of q.windows ?? []) {
      const [kind, name] = w.split(".") as [string, string];
      windowed.set(kind, [...(windowed.get(kind) ?? []), name]);
    }
    const wanted = (kind: string) => !partial || whole.has(kind) || windowed.has(kind);
    const inPart = (row: Row) =>
      !partial ||
      whole.has(row.kind) ||
      (windowed.get(row.kind) ?? []).some((name) => options.windows![row.kind]![name]!(user, row));
    for (const e of page) {
      if (e.for !== undefined && e.for !== user) continue;
      if (!wanted(e.kind)) continue;
      const k = key(e.kind, e.id);
      // The caller could hold the row only if it was logged at or before `since`.
      const born = since <= s.renumbered ? e.prevBorn : e.born;
      named.set(k, named.get(k) || (e.for === user && born !== undefined && born <= since));
    }
    const rows: PullResponse["rows"] = [];
    const deleted: PullResponse["deleted"] = [];
    for (const [k, addressed] of named) {
      const row = s.rows.get(k)!;
      const { kind, id, version, data } = row;
      const visible = sees(user, q.scope, row);
      if (data && visible) {
        if (inPart({ kind, id, version, data })) rows.push({ kind, id, version, data });
        // Out of every window it was asked by: a tombstone unless this is a bootstrap. The
        // caller may hold a row logged after `since` (two cursors joined at the lower one).
        else if (since > 0) deleted.push({ kind, id, version });
      }
      // A row this caller can't see is only ever a tombstone when they could have held it.
      else if (visible || addressed) deleted.push({ kind, id, version });
    }
    return { scope: q.scope, seq, epoch: s.epoch, has_more, reset, rows, deleted };
  }

  /** A window the pull names that the host does not offer. */
  const unknownWindow = (q: PullQuery) =>
    (q.windows ?? []).some((w) => {
      const [kind, name] = w.split(".") as [string, string];
      return (
        !Object.hasOwn(options.windows ?? {}, kind) || !Object.hasOwn(options.windows![kind]!, name)
      );
    });

  function fetchRows(user: string, { scope, keys }: FetchRequest): FetchResponse {
    const s = state(scope);
    const found = new Map<string, Row>();
    const take = (row: StoredRow | undefined) => {
      if (row?.data && sees(user, scope, row))
        found.set(key(row.kind, row.id), {
          kind: row.kind,
          id: row.id,
          version: row.version,
          data: row.data,
        });
    };
    for (const k of keys) {
      if ("id" in k) take(s.rows.get(key(k.kind, k.id)));
      // shortcut: scans every row per field key; a real adapter asks an index.
      else
        for (const row of s.rows.values())
          if (row.kind === k.kind && row.data?.[k.field] === k.value) take(row);
    }
    return { scope, seq: s.seq, epoch: s.epoch, rows: [...found.values()] };
  }

  function execute(user: string, scope: Scope, c: Command): Receipt {
    const handler = Object.hasOwn(options.commands, c.name) ? options.commands[c.name] : undefined;
    if (!handler) return { id: c.id, status: "rejected", code: "unknown_command" };
    const s = state(scope);
    const denied = (): Receipt => {
      const receipt: Receipt = { id: c.id, status: "rejected", code: "permission_denied" };
      unstored.add(receipt);
      return receipt;
    };
    const unseen = (k: string) => {
      const row = s.rows.get(k);
      return !!row && !sees(user, scope, row);
    };
    // Before the version check, so a conflict never hands back an unseen row's version.
    if ((c.base_versions ?? []).some((ref) => unseen(key(ref.kind, ref.id)))) return denied();
    const based = (c.base_versions ?? []).map(
      (ref) => [ref, s.rows.get(key(ref.kind, ref.id))] as const,
    );
    if (based.some(([ref, row]) => row?.version !== ref.version)) {
      const current = based.flatMap(([, row]) =>
        row ? [{ kind: row.kind, id: row.id, version: row.version }] : [],
      );
      return { id: c.id, status: "conflicted", code: "version_conflict", result: { current } };
    }

    const writes = new Map<string, StoredRow>();
    const revealed: { kind: string; id: string; for: string }[] = [];
    const guard = (kind: string, id: string) => {
      if (unseen(key(kind, id))) throw UNSEEN;
    };
    const tx: Tx = {
      user,
      scope,
      get(kind, id) {
        guard(kind, id);
        const row = writes.get(key(kind, id)) ?? s.rows.get(key(kind, id));
        return row?.data ? { version: row.version, data: structuredClone(row.data) } : undefined;
      },
      put(kind, id, data) {
        guard(kind, id);
        const version = (s.rows.get(key(kind, id))?.version ?? 0) + 1;
        writes.set(key(kind, id), { kind, id, version, data: structuredClone(data) });
      },
      delete(kind, id) {
        const last = tx.get(kind, id)?.data;
        if (!last) return;
        writes.set(key(kind, id), {
          kind,
          id,
          version: (s.rows.get(key(kind, id))?.version ?? 0) + 1,
          data: null,
          last,
        });
      },
      visibilityChanged(forUser, kind, id) {
        revealed.push({ kind, id, for: forUser });
      },
    };
    let result: Record<string, unknown> | void;
    try {
      result = handler(tx, c.args);
    } catch (e) {
      if (e === UNSEEN) return denied();
      if (!(e instanceof CommandError))
        return { id: c.id, status: "rejected", code: "internal_error" };
      return { id: c.id, status: e.status, code: e.code, ...(e.message && { message: e.message }) };
    }
    for (const [k, row] of writes) {
      // A row deleted in the same transaction that created it never existed.
      const dead = !s.rows.get(k)?.data;
      if (!row.data && dead) continue;
      s.rows.set(k, row);
      log(s, row, undefined, dead);
    }
    logVisibility(s, revealed);
    return { id: c.id, status: "accepted", seq: s.seq, ...(result && { result }) };
  }

  /**
   * Logs a change at the next seq in place of the row's last entry (D25), so the log holds each
   * row once; a visibility entry replaces only the same row's for the same user. `fresh`: the
   * row is new (or re-created after a delete), so no client could hold it before this seq.
   */
  function log(s: ScopeSnapshot, row: StoredRow, forUser?: string, fresh = false) {
    const ofRow = (e: LogEntry) => e.kind === row.kind && e.id === row.id;
    // The row's own entry: a visibility entry from before a delete keeps the old `born`.
    const prior = fresh ? undefined : s.log.find((e) => ofRow(e) && e.for === undefined);
    const born = prior?.born ?? s.seq + 1;
    const prevBorn = prior?.prevBorn;
    const last = s.log.findIndex((e) => ofRow(e) && e.for === forUser);
    if (last >= 0) s.log.splice(last, 1);
    const { kind, id, version } = row;
    s.log.push({
      kind,
      id,
      version,
      seq: ++s.seq,
      born,
      ...(prevBorn !== undefined && { prevBorn }),
      ...(forUser && { for: forUser }),
    });
  }

  /** Visibility entries, at each row's current version; none for a row that never existed. */
  function logVisibility(s: ScopeSnapshot, entries: { kind: string; id: string; for: string }[]) {
    for (const e of entries) {
      const row = s.rows.get(key(e.kind, e.id));
      if (row) log(s, row, e.for);
    }
  }

  function run(user: string, scope: Scope, c: Command, writable: boolean): Receipt {
    for (const [other, { receipts }] of scopes) {
      const seen = receipts.get(c.id);
      if (seen)
        return other === scope ? seen : { id: c.id, status: "rejected", code: "command_id_in_use" };
    }
    // Not stored: nothing ran, so the same command may run once the caller can write.
    if (!writable) return { id: c.id, status: "rejected", code: "permission_denied" };
    const s = state(scope);
    const last = s.seq;
    const receipt = execute(user, scope, c);
    // Stored with the commit, before anyone is told: a command that committed always replays.
    // An unseen row's denial is not: nothing ran, so it may run once the caller can see the row.
    if (!unstored.has(receipt)) s.receipts.set(c.id, receipt);
    if (s.seq > last) moved(scope);
    return receipt;
  }

  function stream(scopeList: Scope[]): Response {
    let sub: StreamSub | undefined;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (text: string) => controller.enqueue(encoder.encode(text));
        const ping = setInterval(() => {
          try {
            write(": ping\n\n");
          } catch {
            sub!.close();
          }
        }, PING_MS);
        // A stream nobody closed never holds the process open.
        if (typeof ping === "object") ping.unref();
        sub = {
          scopes: new Set(scopeList),
          send: (scope) => write(`event: seq\ndata: ${JSON.stringify(position(scope))}\n\n`),
          close: () => {
            streams.delete(sub!);
            clearInterval(ping);
            // Ends the response, so the client sees the stream is down and polls.
            controller.error(new Error("stream dropped"));
          },
        };
        streams.add(sub);
        for (const scope of sub.scopes) sub.send(scope);
      },
      cancel() {
        sub?.close();
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = `${req.method} ${url.pathname}`;
    const mismatch = protocolMismatch(req);
    if (mismatch) return mismatch;
    if (!["GET /pull", "POST /push", "GET /stream", "POST /fetch"].includes(path))
      return new Response(null, { status: 404 });
    const user = options.authenticate(req);
    if (user === null) return fail(401, "unauthenticated", "Sign in first.");
    const forbidden = () => fail(403, "scope_forbidden", "You can't read this scope.");
    const invalid = (what: string) => fail(400, "invalid_request", `Malformed ${what}.`);

    if (path === "GET /pull") {
      const query = parsePullQuery(url.searchParams);
      if (!query || unknownWindow(query)) return invalid("pull query");
      if (!options.canRead(user, query.scope)) return forbidden();
      return Response.json(pull(user, query));
    }

    if (path === "POST /fetch") {
      const request = await parseFetch(req);
      if (request instanceof Response) return request;
      if (!options.canRead(user, request.scope)) return forbidden();
      return Response.json(fetchRows(user, request));
    }

    if (path === "POST /push") {
      const push = await parsePush(req);
      if (push instanceof Response) return push;
      if (!options.canRead(user, push.scope)) return forbidden();
      const writable = options.canWrite(user, push.scope);
      return Response.json({
        results: push.commands.map((c) => run(user, push.scope, c, writable)),
      });
    }

    const scopeList = parseStreamQuery(url.searchParams);
    if (!scopeList) return invalid("stream query");
    if (!scopeList.every((s) => options.canRead(user, s))) return forbidden();
    return stream(scopeList);
  }

  const handle = async (req: Request) => {
    try {
      return await route(req);
    } catch {
      return fail(500, "internal_error", "Something went wrong.");
    }
  };

  return {
    handle,
    bumpEpoch(scope) {
      state(scope).epoch = nextEpoch(scope);
      moved(scope);
    },
    visibilityChanged(scope, user, rows) {
      const s = state(scope);
      const last = s.seq;
      logVisibility(
        s,
        rows.map(({ kind, id }) => ({ kind, id, for: user })),
      );
      if (s.seq > last) moved(scope);
    },
    pruneTombstones(scope) {
      const s = state(scope);
      const removal = (e: LogEntry) => e.for !== undefined || !s.rows.get(key(e.kind, e.id))?.data;
      if (!s.log.some(removal)) return;
      for (const e of s.log) if (removal(e)) s.horizon = Math.max(s.horizon, e.seq);
      for (const [k, row] of s.rows) if (!row.data) s.rows.delete(k);
      // Every kept entry moves past every cursor handed out so far: a bootstrap's cursor then never
      // sits below the horizon, where it would look like an old client's and reset forever. Only
      // the row's own entry is kept, so a cursor after the prune holds the row once past it.
      s.renumbered = s.seq;
      s.log = s.log
        .filter((e) => !removal(e))
        .map((e) => ({ ...e, prev: e.seq, prevBorn: e.born, seq: ++s.seq, born: s.seq }));
      if (s.seq > s.renumbered) moved(scope);
    },
    snapshot: (scope) => structuredClone(state(scope)),
    restore(scope, snapshot, { keepEpoch = false } = {}) {
      const restored = structuredClone(snapshot);
      if (!keepEpoch) restored.epoch = nextEpoch(scope);
      scopes.set(scope, restored);
      moved(scope);
    },
    listen(port) {
      const serve = async (req: IncomingMessage, res: ServerResponse) => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers))
          if (v !== undefined) headers.set(k, String(v));
        const body = await new Promise<Uint8Array<ArrayBuffer> | undefined>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let size = 0;
          req.on("data", (chunk: Buffer) => {
            // Past the limit the rest is read and dropped, so the 413 reaches the client.
            if (size > MAX_PUSH_BYTES) return;
            chunks.push(chunk);
            if ((size += chunk.length) > MAX_PUSH_BYTES) resolve(Buffer.concat(chunks));
          });
          req.on("end", () => resolve(chunks.length ? Buffer.concat(chunks) : undefined));
          req.on("close", () => reject(new Error("request aborted")));
        });
        const response = await handle(
          new Request(`http://${req.headers.host}${req.url}`, {
            method: req.method,
            headers,
            body,
          }),
        );
        response.headers.forEach((v, k) => res.setHeader(k, v));
        res.writeHead(response.status);
        if (!response.body) return void res.end();
        // pipeline cancels the body (and so the stream's subscription) when the client goes away.
        pipeline(
          Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
          res,
          () => {},
        );
      };
      // Nothing a client does (an aborted upload) may crash the process.
      const http = createServer((req, res) => void serve(req, res).catch(() => res.destroy()));
      return new Promise((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, "127.0.0.1", () => {
          const { port: bound } = http.address() as import("node:net").AddressInfo;
          resolve({
            url: `http://127.0.0.1:${bound}`,
            close: () =>
              new Promise<void>((done) => {
                http.close(() => done());
                http.closeAllConnections();
              }),
          });
        });
      });
    },
  };
}
