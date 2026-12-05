// The sync loop (docs/protocol.md, "The outbox" and "Errors"): per scope, push the queued
// and sent commands, then pull until caught up, then rebuild the view. Runs on open, when the
// network comes back, when a command is queued (D1), on `sync()`, on a stream event past its
// place, and again with backoff after a failure.
import {
  MAX_FETCH_KEYS,
  MAX_PUSH_BYTES,
  MAX_PUSH_COMMANDS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  type ErrorResponse,
  type FetchResponse,
  type PullResponse,
  type PushResponse,
  type RowRef,
  type Scope,
  type StreamEvent,
} from "@tideline/protocol";

import type { Collections, Commands } from "./commands.ts";
import { acknowledge, applyReceipts, markSent, reject, sendable, type Outbox } from "./outbox.ts";
import type { Storage } from "./storage.ts";
import { keyString, type Key, type LocalStore } from "./store.ts";

export interface Network {
  online(): boolean;
  /** Calls back when the network may have come or gone. Returns the unsubscribe. */
  subscribe(onChange: () => void): () => void;
}

/** The browser's: `navigator.onLine` and the window's `online` and `offline` events. */
export const browserNetwork: Network = {
  online: () => globalThis.navigator?.onLine ?? true,
  subscribe(onChange) {
    for (const type of ["online", "offline"]) globalThis.addEventListener?.(type, onChange);
    return () => {
      for (const type of ["online", "offline"]) globalThis.removeEventListener?.(type, onChange);
    };
  },
};

/** A request that failed as a whole: `code` from the error body, or `network` when none came back. */
export class SyncError extends Error {
  readonly status: number;
  readonly code: string;
  /** On `protocol_mismatch`: the protocol versions the server speaks. */
  readonly supported?: number[];
  constructor(status: number, code: string, message?: string, supported?: number[]) {
    super(message ?? code);
    this.status = status;
    this.code = code;
    if (supported) this.supported = supported;
  }
}

export interface SyncStatus {
  online: boolean;
  /** Commands the server has not answered yet: queued or sent. */
  pending: number;
  /** Why the last round failed; undefined once one succeeds. */
  error: unknown;
  /** Set when the server speaks none of this client's protocol versions: syncing has stopped
   * until the app is updated (or the server is). `supported`: the versions the server speaks. */
  protocolMismatch?: { supported: number[] };
}

/** Only a 426 with the protocol_mismatch body: a proxy's bare 426, or the code on another status, is retried. */
const isMismatch = (error: unknown): error is SyncError =>
  error instanceof SyncError && error.status === 426 && error.code === "protocol_mismatch";

/** The status `error` reads as: `protocolMismatch` when the server refused our protocol. */
export const statusOf = (online: boolean, pending: number, error: unknown): SyncStatus =>
  isMismatch(error)
    ? { online, pending, error, protocolMismatch: { supported: error.supported ?? [] } }
    : { online, pending, error };

export interface Sync {
  /** Pushes, then pulls every scope until caught up. Offline it does nothing. Rejects with a
   * SyncError if a round fails; a retry is already scheduled unless it was a 401, a 426 or every failing scope got a 400. */
  sync(): Promise<void>;
  /** The same object until it changes, so it can back `useSyncExternalStore`. */
  status(): SyncStatus;
  /** Called when the status changes. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Stops listening and retrying. */
  close(): void;
}

/**
 * One run of pulls: `tokens` are what it asks for (`note`: the kind; `task.open`: a window),
 * null for the whole scope. `done` once it has caught up, its first bootstrap over.
 */
interface Stream {
  tokens: string[] | null;
  seq: number;
  done: boolean;
}

/** Where a scope is: each stream's `seq`, and the `epoch` to send back. `rows` are the rows it
 * holds, so a reset or a 403 can drop them. A bootstrap group pulls as a stream of its own
 * until it catches up, then joins the others (docs/protocol.md, "Loading"). */
interface Cursor {
  epoch?: string;
  rows: RowRef[];
  streams: Stream[];
  /** The per-kind schema hashes its streams were planned under (D24). */
  hashes?: Record<string, string>;
}

const BY_STATUS: Record<number, string> = {
  400: "invalid_request",
  401: "unauthenticated",
  403: "scope_forbidden",
  413: "batch_too_large",
};

/** Failures that stop syncing until the app opens a new loop: retrying asks the same again. */
const stops = (e: unknown) =>
  isMismatch(e) || (e instanceof SyncError && e.code === "unauthenticated");

const cursorKey = (scope: Scope) => `cursor:${scope}`;
const rowKey = ({ kind, id }: RowRef) => `${kind}/${id}`;
/** The kind a token asks for: `task.open` is a window of `task`. */
const kindOfToken = (token: string) => token.split(".")[0]!;
/** Whether a stream pulls `kind`'s rows. */
const covers = (stream: Stream, kind: string) =>
  stream.tokens === null || stream.tokens.some((t) => kindOfToken(t) === kind);
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** How often each scope is pulled while the stream is down (docs/protocol.md, "Stream"). */
const POLL_MS = 30_000;

/** A queued command waits this long for others to join its push. */
const PUSH_DELAY_MS = 50;

/** A stream silent this long is dead: the server pings at least every 30 seconds. */
const IDLE_MS = 45_000;

/** The `seq` events in a server-sent events body. A malformed one is dropped, not fatal.
 * Ends when nothing, not even a ping, arrives for IDLE_MS. */
async function* seqEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  // Abort may not reach a body that is already flowing; cancelling the reader always does.
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const decoder = new TextDecoder();
  let buffer = "";
  let cr = ""; // a trailing \r waits for the next chunk: it may be half of \r\n
  try {
    for (;;) {
      clearTimeout(idle);
      idle = setTimeout(cancel, IDLE_MS);
      const { done, value } = await reader.read();
      if (done) return;
      const text = cr + decoder.decode(value, { stream: true });
      cr = text.endsWith("\r") ? "\r" : "";
      buffer += text.slice(0, text.length - cr.length).replace(/\r\n?/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const lines = buffer.slice(0, end).split("\n");
        buffer = buffer.slice(end + 2);
        const field = (name: string) =>
          lines.filter((l) => l.startsWith(`${name}:`)).map((l) => l.slice(name.length + 1).trim());
        if (field("event")[0] !== "seq") continue;
        try {
          const e = JSON.parse(field("data").join("\n")) as StreamEvent;
          if (typeof e.scope === "string" && Number.isInteger(e.seq) && typeof e.epoch === "string")
            yield e;
        } catch {
          // Dropped: a later event says everything this one did.
        }
      }
    }
  } finally {
    clearTimeout(idle);
    cancel();
  }
}

/** Backoff after `attempt` failures in a row: 1s doubling to 30s, less up to half at random. */
export const retryDelay = (attempt: number) =>
  Math.min(30_000, 1000 * 2 ** attempt) * (1 - Math.random() / 2);

export async function openSync({
  url,
  scopes: scopeList,
  headers = {},
  storage,
  store,
  outbox,
  commands,
  fetch = (input, init) => globalThis.fetch(input, init),
  network = browserNetwork,
  live = true,
  collections,
  batchMs = 50,
  onFetchFailed,
}: {
  /** The base URL the adapter's three routes sit under. */
  url: string;
  scopes: Scope[];
  /** Sent with every request, for the host app's own authentication. */
  headers?: Record<string, string>;
  storage: Storage;
  store: LocalStore;
  outbox: Outbox;
  commands: Commands;
  fetch?: typeof globalThis.fetch;
  network?: Network;
  /** Listen for other clients' changes: the stream, or polling while it is down. Default true. */
  live?: boolean;
  /** How each kind loads (docs/protocol.md, "Partial pull"). Without it, the whole scope. */
  collections?: Collections;
  /** How long reads of sets the device lacks are collected into one fetch. Default 50 ms. */
  batchMs?: number;
  /** Told which asks a fetch failed and why: a 400 refuses them for good, else the round
   * fails and they go again on the backoff. */
  onFetchFailed?: (asks: { kind: string; key: Key }[], error: unknown) => void;
}): Promise<Sync> {
  const base = url.replace(/\/$/, "");
  const scopes = new Set(scopeList);

  // What to ask for: bootstrap groups of tokens, in priority order, and the on-demand kinds.
  const onDemand = new Set<string>();
  const byPriority = new Map<number, string[]>();
  for (const [kind, { load = {} }] of Object.entries(collections ?? {})) {
    if (load.mode === "on_demand") {
      onDemand.add(kind);
      continue;
    }
    const tokens = load.mode === "windowed" ? load.windows.map((w) => `${kind}.${w}`) : [kind];
    const priority = load.priority ?? 0;
    byPriority.set(priority, [...(byPriority.get(priority) ?? []), ...tokens]);
  }
  const groups = [...byPriority].sort(([a], [b]) => a - b).map(([, tokens]) => tokens);
  // A whole pull, as before partial sync, unless some kind needs less.
  const whole =
    onDemand.size === 0 && groups.length <= 1 && groups.flat().every((t) => !t.includes("."));

  /** The streams a scope needs: kept where it has them, a new one per group it lacks. */
  function plan(streams: Stream[]): Stream[] {
    // Beside the whole stream, a stream per kind being pulled again after a schema change.
    if (whole)
      return streams.some((s) => s.tokens === null)
        ? streams.filter((s) => s.tokens === null || s.tokens.length)
        : [{ tokens: null, seq: 0, done: false }];
    // shortcut: a kind no longer asked for keeps its rows until the schema hash changes (D14).
    const asked = new Set([...groups.flat(), ...onDemand]);
    // The first stream stays even when nothing is left in it: it holds the scope's place.
    const kept = streams
      .filter((s) => s.tokens !== null)
      .map((s) => ({ ...s, tokens: s.tokens!.filter((t) => asked.has(t)) }))
      .filter((s, i) => s.tokens.length || i === 0);
    const have = new Set(kept.flatMap((s) => s.tokens));
    for (const group of groups) {
      const missing = group.filter((t) => !have.has(t));
      if (missing.length) kept.push({ tokens: missing, seq: 0, done: false });
    }
    // Every kind on demand: one stream of nothing yet, to follow the log.
    return kept.length ? kept : [{ tokens: [], seq: 0, done: false }];
  }

  const cursors = new Map<Scope, Cursor>();
  const lowest = (cursor: Cursor) => Math.min(...cursor.streams.map((s) => s.seq));
  const saveCursor = (scope: Scope, cursor: Cursor) => {
    cursors.set(scope, cursor);
    return storage.write([{ type: "put", store: "meta", key: cursorKey(scope), value: cursor }]);
  };
  const hashes = store.schemaHashes();
  // Read once: a kind marked again below for one scope must not restart in the others.
  const again = store.reloading();
  for (const scope of scopes) {
    const stored = await storage.get<Cursor & { seq?: number }>("meta", cursorKey(scope));
    // A cursor from before partial sync: one whole stream.
    let streams =
      stored?.streams ?? (stored ? [{ tokens: null, seq: stored.seq ?? 0, done: true }] : []);
    let rows = stored?.rows ?? [];
    // A kind the store is reloading starts again from 0 in a stream of its own; a kind whose
    // hash changed since this cursor was planned loses its place; the other kinds keep theirs
    // (D24). shortcut: a reload cut short restarts from 0, not from where it stopped.
    const was = stored?.hashes ?? hashes ?? {};
    const stale = new Set([
      ...again,
      ...[...Object.keys(was), ...Object.keys(hashes ?? {})].filter((k) => was[k] !== hashes?.[k]),
    ]);
    if (stored && stale.size) {
      streams = streams.map((s) =>
        s.tokens ? { ...s, tokens: s.tokens.filter((t) => !stale.has(kindOfToken(t))) } : s,
      );
      // A kind stale only in this cursor (its scope was shut during the reload) and still
      // defined is pulled again too, and reads reloading until every scope has it again.
      const pull = [...stale].filter((k) => again.includes(k) || store.defines(k));
      if (whole && pull.length) {
        streams.push({ tokens: pull, seq: 0, done: false });
        await store.markReloading(pull);
      }
      rows = rows.filter((r) => !stale.has(r.kind));
    }
    const cursor: Cursor = { epoch: stored?.epoch, rows, streams: plan(streams), hashes };
    cursors.set(scope, cursor);
    if (stored && stale.size) await saveCursor(scope, cursor);
  }

  /** Tells the store which kinds have bootstrapped in every scope. */
  async function updateComplete() {
    // A kind pulled again after a schema change is back once no scope is still bootstrapping
    // it and some stream that asks for it has caught up (or none asks for it at all).
    for (const kind of store.reloading()) {
      const back = [...scopes].every((scope) => {
        const { streams } = cursors.get(scope)!;
        // Only a token stream blocks: the whole stream behind it may still be catching up.
        return (
          !streams.some((s) => !s.done && s.tokens?.some((t) => kindOfToken(t) === kind)) &&
          (streams.some((s) => s.done && covers(s, kind)) || !streams.some((s) => covers(s, kind)))
        );
      });
      if (back) await store.reloaded(kind);
    }
    if (!collections) return;
    // A whole scope holds kinds the definitions leave out too: all of them, once caught up.
    if (
      whole &&
      [...scopes].every((scope) => cursors.get(scope)!.streams.find((s) => !s.tokens)?.done)
    )
      return store.setComplete("all");
    const kinds = Object.keys(collections).filter(
      (kind) =>
        !onDemand.has(kind) &&
        [...scopes].every((scope) =>
          cursors.get(scope)!.streams.some((s) => s.done && covers(s, kind)),
        ),
    );
    store.setComplete(kinds);
  }
  await updateComplete();

  // On-demand keys a read asked for, by kind and key; fetched after the round's pulls.
  const wanted = new Map<string, { kind: string; key: Key }>();
  // Keys the server answered 400: never asked again while this loop runs.
  const refused = new Set<string>();
  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        ...init,
        headers: { ...headers, ...init.headers, [PROTOCOL_HEADER]: `${PROTOCOL_VERSION}` },
      });
    } catch (error) {
      throw new SyncError(0, "network", String(error));
    }
    if (res.ok) return (await res.json()) as T;
    const body = (await res.json().catch(() => undefined)) as ErrorResponse | undefined;
    // The status decides; a proxy or a login page may answer without the error body. A 426 stops
    // only with the protocol_mismatch body: a proxy may send a bare one. Any other failure is
    // retried like a 500.
    const code = BY_STATUS[res.status] ?? body?.error?.code ?? "internal_error";
    throw new SyncError(res.status, code, body?.error?.message, body?.error?.supported);
  }

  // The outbox changes in memory at once: rebuild the view now, even if the disk write fails.
  const settle = (transition: Parameters<Outbox["update"]>[0]) => {
    const saved = outbox.update(transition);
    commands.rebase();
    return saved;
  };

  async function push(scope: Scope) {
    const empty = bytes({ scope, commands: [] });
    let pending = sendable(outbox.all()).filter((e) => e.scope === scope);
    // Too large even alone: splitting can't help, so it is never sent.
    const tooLarge = pending.filter((e) => empty + bytes(e.command) > MAX_PUSH_BYTES);
    if (tooLarge.length) {
      const ids = tooLarge.map((e) => e.command.id);
      await settle((q) => reject(q, ids, "command_too_large"));
      pending = pending.filter((e) => !tooLarge.includes(e));
    }
    let limit = MAX_PUSH_COMMANDS;
    while (pending.length) {
      let size = empty;
      let n = 0;
      while (n < Math.min(limit, pending.length)) {
        size += bytes(pending[n]!.command) + (n ? 1 : 0);
        if (n && size > MAX_PUSH_BYTES) break;
        n++;
      }
      const batch = pending.slice(0, n);
      const ids = batch.map((e) => e.command.id);
      await outbox.update((q) => markSent(q, ids));
      try {
        const { results } = await request<PushResponse>("/push", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope, commands: batch.map((e) => e.command) }),
        });
        await settle((q) => applyReceipts(q, results));
      } catch (error) {
        const code = error instanceof SyncError ? error.code : undefined;
        if (code === "batch_too_large" && n > 1) {
          limit = Math.ceil(n / 2);
          continue;
        }
        if (code === "batch_too_large") await settle((q) => reject(q, ids, "command_too_large"));
        else if (code === "invalid_request") await settle((q) => reject(q, ids, code));
        else throw error;
      }
      pending = pending.slice(n);
    }
  }

  /** Pulls one stream once. A reset moves it to the front. */
  async function pullPage(scope: Scope, index: number): Promise<{ more: boolean; reset: boolean }> {
    const cursor = cursors.get(scope)!;
    const stream = cursor.streams[index]!;
    const query = new URLSearchParams({ scope });
    // A stream not yet past its bootstrap's first page bootstraps; the rest send their place.
    if (cursor.epoch !== undefined && (stream.done || stream.seq > 0)) {
      query.set("since", String(stream.seq));
      query.set("epoch", cursor.epoch);
    }
    if (stream.tokens) {
      query.set("kinds", stream.tokens.filter((t) => !t.includes(".")).join(","));
      const windows = stream.tokens.filter((t) => t.includes("."));
      if (windows.length) query.set("windows", windows.join(","));
    }
    const page = await request<PullResponse>(`/pull?${query}`);
    // A bootstrap in a new epoch says the other streams are stale too.
    const reset = page.reset || (cursor.epoch !== undefined && page.epoch !== cursor.epoch);

    // On a reset the rows held before go, except those this page brings back.
    const held = new Map(reset ? [] : cursor.rows.map((r) => [rowKey(r), r]));
    // An on-demand kind keeps what it holds, what a set it fetched covers and what a pending
    // command shows; the rest of its changes are dropped (docs/protocol.md, "Partial pull").
    // A reset drops its records, so it keeps only the pending ones: reads fetch the rest again.
    const adopted: RowRef[] = [];
    const rows = page.rows.filter((row) => {
      if (!onDemand.has(row.kind)) return true;
      if (!reset && (held.has(rowKey(row)) || store.covers(row))) return true;
      if (!store.pending(row.kind, row.id)) return false;
      adopted.push(row);
      return true;
    });
    const put = new Set(rows.map(rowKey));
    const dropped = reset ? cursor.rows.filter((r) => !put.has(rowKey(r))) : [];
    for (const { kind, id, version } of rows)
      held.set(rowKey({ kind, id, version }), { kind, id, version });
    for (const r of page.deleted) held.delete(rowKey(r));

    const moved: Stream = {
      tokens: stream.tokens,
      seq: page.seq,
      // A reset bootstraps again: not caught up until its last page.
      done: (!reset && stream.done) || !page.has_more,
    };
    const streams = reset
      ? // This stream goes on from here; every other part bootstraps again. It keeps following
        // every on-demand kind any stream followed or a fetch is asking for: pending rows come back.
        plan([
          {
            ...moved,
            tokens: moved.tokens && [
              ...new Set([
                ...moved.tokens,
                ...cursor.streams.flatMap((s) => s.tokens ?? []).filter((t) => onDemand.has(t)),
                ...[...wanted.values()].map((w) => w.kind),
              ]),
            ],
          },
        ])
      : cursor.streams.map((s, i) => (i === index ? moved : s));
    // shortcut: the held list is rewritten on every page; key it per row if scopes grow past
    // a few thousand rows.
    const next: Cursor = { ...cursor, epoch: page.epoch, rows: [...held.values()], streams };

    // Rows before the cursor: a crash between the two writes only pulls the page again.
    // Server rows and the rebuilt view land in one tick, so nothing shows a command twice.
    const wrote = store.write({ put: rows, delete: [...page.deleted, ...dropped] });
    const acked = settle((q) => acknowledge(q, scope, reset ? Infinity : lowest(next)));
    await Promise.all([wrote, acked, reset && store.clearRecords()]);
    // Rows past an on-demand kind's bound, adopted or joining a set, push older sets out.
    const evicted = await Promise.all(
      [...new Set(rows.filter((r) => onDemand.has(r.kind)).map((r) => r.kind))].map((kind) =>
        store.addRecords(
          kind,
          adopted.filter((r) => r.kind === kind).map(({ id }) => ({ id })),
        ),
      ),
    );
    const gone = new Set(evicted.flat().map(rowKey));
    await saveCursor(scope, { ...next, rows: next.rows.filter((r) => !gone.has(rowKey(r))) });
    await updateComplete();
    if (!reset && page.has_more && page.seq <= stream.seq)
      throw new SyncError(200, "internal_error", "Pull said has_more but did not advance.");
    return { more: page.has_more, reset };
  }

  /** Pulls every stream until caught up, in order, then joins them into one. */
  async function pull(scope: Scope) {
    for (let index = 0; !closed && index < cursors.get(scope)!.streams.length;) {
      const { more, reset } = await pullPage(scope, index);
      // A reset puts this stream first; it goes on from there.
      if (reset) index = more ? 0 : 1;
      else if (!more) index++;
    }
    const cursor = cursors.get(scope)!;
    if (closed || cursor.streams.length < 2 || !cursor.streams.every((s) => s.done)) return;
    // Caught up together: one stream from the lowest place, which only sends some rows again.
    const joined: Stream = {
      // A whole stream joined by a kind pulled again stays whole.
      tokens: cursor.streams.some((s) => !s.tokens)
        ? null
        : cursor.streams.flatMap((s) => s.tokens ?? []),
      seq: lowest(cursor),
      done: true,
    };
    await saveCursor(scope, { ...cursor, streams: [joined] });
  }

  /** Fetches the keys reads asked for, in every scope, then records them as held in full. */
  async function fetchWanted() {
    const asked = [...wanted];
    if (!asked.length) return;
    try {
      await fetchAsked(asked);
    } catch (error) {
      // Still wanted, so the next round asks again; the refused ones are already told.
      onFetchFailed?.(
        asked.filter(([k]) => wanted.has(k)).map(([, w]) => w),
        error,
      );
      throw error;
    }
  }

  async function fetchAsked(asked: [string, { kind: string; key: Key }][]) {
    // A key is held in full only once some scope the client still reads has answered it.
    let answeredAny = false;
    for (const scope of [...scopes]) {
      // Followed first: from here on every pull names these kinds, so what is fetched stays
      // current (docs/protocol.md, "Fetch").
      let cursor = cursors.get(scope)!;
      const first = cursor.streams[0]!;
      const follow = [...new Set(asked.map(([, w]) => w.kind))].filter(
        (kind) => first.tokens && !first.tokens.includes(kind),
      );
      if (follow.length) {
        const streams = [
          { ...first, tokens: [...first.tokens!, ...follow] },
          ...cursor.streams.slice(1),
        ];
        await saveCursor(scope, (cursor = { ...cursor, streams }));
      }
      try {
        for (let i = 0; i < asked.length; i += MAX_FETCH_KEYS) {
          const fetchOnce = () => fetchKeys(scope, asked.slice(i, i + MAX_FETCH_KEYS));
          let got = await fetchOnce();
          if (got.epoch !== cursors.get(scope)!.epoch) {
            // Our copy is out of date: the pull resets it, then the fetch goes again.
            await pull(scope);
            got = await fetchOnce();
            if (got.epoch !== cursors.get(scope)!.epoch)
              throw new SyncError(200, "internal_error", "The epoch keeps moving.");
          }
          cursor = cursors.get(scope)!;
          const held = new Map(cursor.rows.map((r) => [rowKey(r), r]));
          // Rows that arrive both ways keep the higher version.
          const fresh = got.rows.filter((r) => (held.get(rowKey(r))?.version ?? 0) < r.version);
          for (const { kind, id, version } of fresh)
            held.set(rowKey({ kind, id, version }), { kind, id, version });
          await store.write({ put: fresh });
          await saveCursor(scope, { ...cursor, rows: [...held.values()] });
        }
        answeredAny = true;
      } catch (error) {
        if (!(error instanceof SyncError && error.code === "scope_forbidden")) throw error;
        await forbid(scope);
      }
    }
    const answered = answeredAny ? asked.filter(([k]) => !refused.has(k)) : [];
    for (const kind of new Set(answered.map(([, w]) => w.kind))) {
      const evicted = await store.addRecords(
        kind,
        answered.filter(([, w]) => w.kind === kind).map(([, w]) => w.key),
      );
      if (!evicted.length) continue;
      const gone = new Set(evicted.map(rowKey));
      for (const [scope, cursor] of cursors)
        await saveCursor(scope, {
          ...cursor,
          rows: cursor.rows.filter((r) => !gone.has(rowKey(r))),
        });
    }
    for (const [k] of asked) wanted.delete(k);
  }

  /**
   * Fetches keys in one request. A 400 halves the batch until the key the server won't answer
   * (a field it doesn't let callers ask by) is alone: that key is dropped and its read stays
   * not loaded, the rest are fetched. Halves read at different epochs answer with none, so the
   * caller pulls and asks again.
   */
  async function fetchKeys(
    scope: Scope,
    keys: [string, { kind: string; key: Key }][],
  ): Promise<Pick<FetchResponse, "epoch" | "rows">> {
    try {
      return await request<FetchResponse>("/fetch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope, keys: keys.map(([, { kind, key }]) => ({ kind, ...key })) }),
      });
    } catch (error) {
      if (!(error instanceof SyncError && error.code === "invalid_request")) throw error;
      if (keys.length === 1) {
        console.error(error);
        wanted.delete(keys[0]![0]);
        refused.add(keys[0]![0]);
        onFetchFailed?.([keys[0]![1]], error);
        return { epoch: cursors.get(scope)!.epoch!, rows: [] };
      }
      const half = Math.ceil(keys.length / 2);
      const [a, b] = [
        await fetchKeys(scope, keys.slice(0, half)),
        await fetchKeys(scope, keys.slice(half)),
      ];
      return { epoch: a.epoch === b.epoch ? a.epoch : "", rows: [...a.rows, ...b.rows] };
    }
  }

  /** 403: the caller may no longer read the scope. Drop it, and say what did not sync. */
  async function forbid(scope: Scope) {
    scopes.delete(scope);
    await store.write({ delete: cursors.get(scope)?.rows ?? [] });
    cursors.delete(scope);
    await storage.write([{ type: "delete", store: "meta", key: cursorKey(scope) }]);
    await store.clearRecords();
    await updateComplete();
    await settle((q) =>
      reject(
        q,
        sendable(q).flatMap((e) => (e.scope === scope ? [e.command.id] : [])),
        "scope_forbidden",
      ),
    );
  }

  async function round() {
    // One failing scope must not hold up the others: each goes, then one failure is thrown,
    // a 426 first (the app says "update", not "sign in"), then a 401, then any retryable one, so a 400 elsewhere can't suppress the backoff.
    const failures: unknown[] = [];
    for (const scope of [...scopes]) {
      if (closed) return;
      try {
        await push(scope);
        await pull(scope);
      } catch (error) {
        if (error instanceof SyncError && error.code === "scope_forbidden") await forbid(scope);
        else failures.push(error);
      }
    }
    const code = (e: unknown) => (e instanceof SyncError ? e.code : undefined);
    if (!failures.length && !closed) await fetchWanted();
    if (failures.length)
      throw (
        failures.find(isMismatch) ??
        failures.find(stops) ??
        failures.find((e) => code(e) !== "invalid_request") ??
        failures[0]
      );
  }

  let running: Promise<void> | undefined;
  let next: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  /** A 401 or 426: nothing syncs again in this loop. */
  let stopped: SyncError | undefined;
  let closed = false;

  let lastError: unknown;
  const status = () => statusOf(network.online(), sendable(outbox.all()).length, lastError);
  let current: SyncStatus = status();
  const listeners = new Set<() => void>();
  const report = () => {
    const next = status();
    if (
      next.online === current.online &&
      next.pending === current.pending &&
      next.error === current.error
    )
      return;
    current = next;
    for (const listener of listeners) {
      // One broken subscriber must not hide the change from the rest or lose a save.
      try {
        listener();
      } catch (error) {
        console.error(error);
      }
    }
  };

  async function start() {
    clearTimeout(timer);
    timer = undefined;
    try {
      await round();
      attempt = 0;
      lastError = undefined;
      report();
    } catch (error) {
      lastError = error;
      report();
      const code = error instanceof SyncError ? error.code : undefined;
      if (stops(error)) {
        stopped = error as SyncError;
        stopListening();
      }
      // A 400 on pull is a client bug: retrying asks the same thing again. The next sync() tries.
      else if (!closed && code !== "invalid_request")
        timer = setTimeout(() => {
          timer = undefined;
          kick();
        }, retryDelay(attempt++));
      throw error;
    } finally {
      running = undefined;
    }
  }

  function sync(): Promise<void> {
    // 401: nothing syncs until the host app signs in again and opens a new loop. 426: until the
    // app (or the server) is updated.
    if (stopped) return Promise.reject(stopped);
    if (closed || !network.online()) return Promise.resolve();
    if (!running) return (running = start());
    // One round at a time; calls during a round share the one after it.
    return (next ??= running
      .catch(() => {})
      .then(() => {
        next = undefined;
        return sync();
      }));
  }

  // The live stream, after keel's use-job-stream.ts: polling covers only the gap while it is
  // down. Read over fetch, not EventSource, so the host's headers go with it.
  let stream: AbortController | undefined;
  let streamTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let streamAttempt = 0;

  function stopListening() {
    clearTimeout(streamTimer);
    clearInterval(pollTimer);
    pollTimer = undefined;
    stream?.abort();
  }

  /** Gap detection: an event past this client's place, or in another epoch, means pull. */
  function poked({ scope, seq, epoch }: StreamEvent) {
    const cursor = cursors.get(scope);
    if (scopes.has(scope) && (!cursor || cursor.epoch !== epoch || seq > lowest(cursor))) kick();
  }

  async function listen() {
    if (closed || stream || stopped || !scopes.size || !network.online()) return;
    clearTimeout(streamTimer);
    const abort = (stream = new AbortController());
    let steady: ReturnType<typeof setTimeout> | undefined;
    try {
      const query = new URLSearchParams([...scopes].map((s) => ["scope", s]));
      const res = await fetch(`${base}/stream?${query}`, {
        headers: {
          ...headers,
          accept: "text/event-stream",
          [PROTOCOL_HEADER]: `${PROTOCOL_VERSION}`,
        },
        cache: "no-store",
        signal: abort.signal,
      });
      if (res.ok && res.body) {
        // Steady only once it outlasts a poll: every connect opens with one event per scope,
        // so a stream a proxy cuts off soon after would otherwise reconnect at once, forever.
        steady = setTimeout(() => (streamAttempt = 0), POLL_MS);
        for await (const event of seqEvents(res.body, abort.signal)) {
          // Live only once it has said something: a body that opens and ends at once is down.
          clearInterval(pollTimer);
          pollTimer = undefined;
          poked(event);
        }
      } else await res.body?.cancel();
    } catch {
      // Down: the same as an ended stream.
    } finally {
      clearTimeout(steady);
      if (stream === abort) stream = undefined;
    }
    if (closed || stopped) return;
    pollTimer ??= setInterval(kick, POLL_MS);
    streamTimer = setTimeout(() => void listen(), retryDelay(streamAttempt++));
  }

  // A background sync (poll, stream poke, a queued command) waits for the round in flight and
  // gives way to its failure backoff. A round begun since then covers it, so it never queues
  // behind one through `next`: that would start as the round fails and skip the backoff.
  const kick = () =>
    void (async () => {
      await running?.catch(() => {});
      if (!running && !timer) await sync();
    })().catch(() => {});
  let fetchTimer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribeMissing = store.onMissing((kind, key) => {
    const k = `${kind} ${keyString(key)}`;
    if (wanted.has(k) || refused.has(k) || !onDemand.has(kind)) return;
    wanted.set(k, { kind, key });
    // Asks within the window go in one fetch (Linear's batch loader waits 50 ms).
    fetchTimer ??= setTimeout(() => {
      fetchTimer = undefined;
      kick();
    }, batchMs);
  });

  const unsubscribe = network.subscribe(() => {
    report();
    if (!network.online()) return;
    // Back online: the failure a backoff waits out was most likely the network, so go now.
    void sync().catch(() => {});
    if (live) void listen();
  });
  // A write syncs in the background (D1): a queued command schedules one push for its burst,
  // unless a failure backoff is pending; then it waits for that retry.
  let pushTimer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribeOutbox = outbox.subscribe(() => {
    report();
    if (pushTimer || timer || !outbox.all().some((e) => e.state === "queued")) return;
    pushTimer = setTimeout(() => {
      pushTimer = undefined;
      kick();
    }, PUSH_DELAY_MS);
  });
  kick();
  if (live) void listen();

  return {
    sync,
    status: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(pushTimer);
      clearTimeout(fetchTimer);
      stopListening();
      unsubscribe();
      unsubscribeOutbox();
      unsubscribeMissing();
    },
  };
}
