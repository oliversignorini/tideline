// The reference server: docs/protocol.md in memory, for the browser core's tests and the conformance suite (D15).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable, pipeline } from "node:stream";

import { Ajv2020 } from "ajv/dist/2020.js";

import type {
  Command,
  ErrorCode,
  PullQuery,
  PullResponse,
  PushRequest,
  Receipt,
  RowRef,
  Scope,
  StreamEvent,
} from "./index.ts";
import { MAX_PULL_LIMIT, MAX_PUSH_BYTES, MAX_PUSH_COMMANDS, schema } from "./index.ts";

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
  get(kind: string, id: string): { version: number; data: Record<string, unknown> } | undefined;
  put(kind: string, id: string, data: Record<string, unknown>): void;
  delete(kind: string, id: string): void;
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
  commands: Record<string, CommandHandler>;
}

/** What `snapshot` captures and `restore` puts back: one scope's rows, change log, receipts and epoch. */
export interface ScopeSnapshot {
  epoch: string;
  log: RowRef[];
  rows: Map<string, StoredRow>;
  /** By command id. Kept with the rows, so a restore forgets the commands it undoes. */
  receipts: Map<string, Receipt>;
}

interface StoredRow extends RowRef {
  /** null: a tombstone. */
  data: Record<string, unknown> | null;
}

export interface ReferenceServer {
  handle(req: Request): Promise<Response>;
  /** Who may see what changed, or the data was replaced: every client of the scope starts over. */
  bumpEpoch(scope: Scope): void;
  snapshot(scope: Scope): ScopeSnapshot;
  /**
   * Put a scope back as it was, under a new epoch, as protocol.md says a restore must.
   * `keepEpoch` keeps the snapshot's epoch, only to test the `since` past last `seq` reset.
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
const isScope = validator("Scope");

/** A pull's query string as a `PullQuery`, `limit` capped; null when malformed. Adapters share it. */
export function parsePullQuery(params: URLSearchParams): PullQuery | null {
  const q: Record<string, unknown> = {};
  for (const [k, v] of params)
    q[k] = (k === "since" || k === "limit") && /^\d+$/.test(v) ? Number(v) : v;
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

const key = (kind: string, id: string) => `${kind}:${id}`;
const fail = (status: number, code: ErrorCode, message: string) =>
  Response.json({ error: { code, message } }, { status });

export function createReferenceServer(options: ReferenceServerOptions): ReferenceServer {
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
        (s = { epoch: nextEpoch(scope), log: [], rows: new Map(), receipts: new Map() }),
      );
    return s;
  };
  const position = (scope: Scope): StreamEvent => {
    const s = state(scope);
    return { scope, seq: s.log.length, epoch: s.epoch };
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

  function pull(q: PullQuery): PullResponse {
    const s = state(q.scope);
    const last = s.log.length;
    const reset = (q.since ?? 0) > 0 && (q.epoch !== s.epoch || q.since! > last);
    const since = reset ? 0 : (q.since ?? 0);
    const page = s.log.slice(since, since + (q.limit ?? 500));
    const seq = since + page.length;
    const named = new Set(page.map((e) => key(e.kind, e.id)));
    const rows: PullResponse["rows"] = [];
    const deleted: PullResponse["deleted"] = [];
    for (const k of named) {
      const { kind, id, version, data } = s.rows.get(k)!;
      if (data) rows.push({ kind, id, version, data });
      else deleted.push({ kind, id, version });
    }
    return { scope: q.scope, seq, epoch: s.epoch, has_more: seq < last, reset, rows, deleted };
  }

  function execute(user: string, scope: Scope, c: Command): Receipt {
    const handler = Object.hasOwn(options.commands, c.name) ? options.commands[c.name] : undefined;
    if (!handler) return { id: c.id, status: "rejected", code: "unknown_command" };
    const s = state(scope);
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
    const tx: Tx = {
      user,
      scope,
      get(kind, id) {
        const row = writes.get(key(kind, id)) ?? s.rows.get(key(kind, id));
        return row?.data ? { version: row.version, data: structuredClone(row.data) } : undefined;
      },
      put(kind, id, data) {
        const version = (s.rows.get(key(kind, id))?.version ?? 0) + 1;
        writes.set(key(kind, id), { kind, id, version, data: structuredClone(data) });
      },
      delete(kind, id) {
        if (!tx.get(kind, id)) return;
        writes.set(key(kind, id), {
          kind,
          id,
          version: (s.rows.get(key(kind, id))?.version ?? 0) + 1,
          data: null,
        });
      },
    };
    let result: Record<string, unknown> | void;
    try {
      result = handler(tx, c.args);
    } catch (e) {
      if (!(e instanceof CommandError))
        return { id: c.id, status: "rejected", code: "internal_error" };
      return { id: c.id, status: e.status, code: e.code, ...(e.message && { message: e.message }) };
    }
    for (const [k, row] of writes) {
      // A row deleted in the same transaction that created it never existed.
      if (!row.data && !s.rows.get(k)?.data) continue;
      s.rows.set(k, row);
      s.log.push({ kind: row.kind, id: row.id, version: row.version });
    }
    return { id: c.id, status: "accepted", seq: s.log.length, ...(result && { result }) };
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
    const last = s.log.length;
    const receipt = execute(user, scope, c);
    // Stored with the commit, before anyone is told: a command that committed always replays.
    s.receipts.set(c.id, receipt);
    if (s.log.length > last) moved(scope);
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
    if (!["GET /pull", "POST /push", "GET /stream"].includes(path))
      return new Response(null, { status: 404 });
    const user = options.authenticate(req);
    if (user === null) return fail(401, "unauthenticated", "Sign in first.");
    const forbidden = () => fail(403, "scope_forbidden", "You can't read this scope.");
    const invalid = (what: string) => fail(400, "invalid_request", `Malformed ${what}.`);

    if (path === "GET /pull") {
      const query = parsePullQuery(url.searchParams);
      if (!query) return invalid("pull query");
      if (!options.canRead(user, query.scope)) return forbidden();
      return Response.json(pull(query));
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
