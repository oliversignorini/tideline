// Many tabs (D13): of the tabs sharing a database, the one holding a Web Lock syncs and is
// the only one writing to disk. The others follow over a BroadcastChannel: the leader sends
// them every row and outbox change, they send it their commands. When the leader closes, the
// browser frees the lock and a waiting tab takes over, rereading disk first: the old leader
// may have written what it never got to broadcast.
import type { Row, RowRef, Scope } from "@tideline/protocol";

import { openCommands, type AnyApplier, type Collections, type Commands } from "./commands.ts";
import { openOutbox, sendable, type Outbox, type OutboxEntry } from "./outbox.ts";
import { openIndexedDbStorage, type Storage } from "./storage.ts";
import { keyString, openLocalStore, type Key, type LocalStore } from "./store.ts";
import {
  browserNetwork,
  openSync,
  retryDelay,
  statusOf,
  SyncError,
  type Network,
  type Sync,
  type SyncStatus,
} from "./sync.ts";

export interface Client {
  /** The collection definitions it was opened with (D17). */
  collections: Collections;
  /** What the app reads. */
  store: LocalStore;
  /** What the app writes through. In a follower, `run` settles once the leader holds the
   * command: it resolves when that is on disk and rejects, like the leader's own, when only
   * in memory (still shown and pushed, but lost if the leader dies first). */
  commands: Commands;
  /** Syncs now in the leader; a follower asks the leader and resolves at once. */
  sync(): Promise<void>;
  /** Online, commands not yet answered, and why the syncing tab's last round failed. The
   * same object until it changes, so it can back `useSyncExternalStore`. */
  status(): SyncStatus;
  /** Called when the status changes. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /**
   * Starts loading `kind`, or the set `key` names, and resolves once it is on hand: for a
   * hover or a route change. A later read of it sends nothing, and asking again while it loads
   * gives the same promise. Rejects when its own fetch fails (the load is retried on the
   * backoff; a round that fails before the fetch is sent doesn't count) or the server refuses
   * the key, and at once for an on-demand kind without a key, which never loads; those two
   * give the same rejected promise every time.
   */
  prefetch(kind: string, key?: Key): Promise<void>;
  /** Whether this tab is the one syncing. */
  leading(): boolean;
  close(): void;
}

type Message =
  // leader → followers
  | { type: "rows"; put?: Row[]; delete?: RowRef[] }
  | { type: "outbox"; queue: readonly OutboxEntry[] }
  | { type: "ran"; ids: string[]; error?: string }
  | { type: "leader" }
  | { type: "complete"; kinds: string[] | "all" }
  | { type: "records" }
  | { type: "error"; error?: PlainError }
  | { type: "failed"; asks: { kind: string; key: Key }[]; error: PlainError }
  // follower → leader
  | { type: "run"; entries: OutboxEntry[] }
  | { type: "sync" }
  | { type: "want"; kind: string; key: Key }
  // a new tab → leader: answer with the last error
  | { type: "hello" };

type PlainError = { message: string; status?: number; code?: string; supported?: number[] };

interface Locks {
  request<T>(name: string, options: { signal?: AbortSignal }, run: () => Promise<T>): Promise<T>;
}

/** For a one-process driver (React Native has no Web Locks): a lock is a queue per name in memory. */
function memoryLocks(): Locks {
  const tails = new Map<string, Promise<unknown>>();
  return {
    request(name, { signal }, run) {
      const turn = (tails.get(name) ?? Promise.resolve()).then(() => {
        signal?.throwIfAborted();
        return run();
      });
      tails.set(
        name,
        turn.catch(() => {}),
      );
      return turn;
    },
  };
}

/** React Native has no BroadcastChannel either, and no other tab to tell. */
const loneChannel = () =>
  ({ onmessage: null, postMessage() {}, close() {} }) as unknown as BroadcastChannel;

/** Opens the database `name` and syncs it from whichever of its tabs leads. `storage` is
 * the driver it keeps its copy in, closed with the client; IndexedDB's database `name` when
 * left out. An Expo app passes `openSqliteStorage(...)`. */
export async function openClient({
  name,
  schemaHash,
  collections,
  appliers,
  url,
  scopes,
  headers,
  fetch,
  network = browserNetwork,
  storage: given,
  batchMs,
}: {
  name: string;
  /** One hash for the whole copy, or one per kind so a change reloads only that kind (D24). */
  schemaHash: string | Readonly<Record<string, string>>;
  collections: Collections;
  appliers: Record<string, AnyApplier>;
  url: string;
  scopes: Scope[];
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  network?: Network;
  storage?: Storage;
  /** How long reads of sets the device lacks are collected into one fetch. Default 50 ms. */
  batchMs?: number;
}): Promise<Client> {
  // Never fall back on a missing navigator.locks alone: a browser hides it off a secure
  // context, and tabs each leading on one IndexedDB overwrite each other's outbox.
  const locks: Locks | undefined = given?.oneProcess ? memoryLocks() : globalThis.navigator?.locks;
  if (!locks)
    throw new Error(
      "tideline needs Web Locks (navigator.locks) to pick one syncing tab, and this browser hides them: the page is not a secure context. Serve it over https or from localhost.",
    );
  let leading = false;
  let closed = false;
  let toDisk = true;
  // Open before reading disk, so nothing the leader sends meanwhile is missed.
  const channel =
    typeof BroadcastChannel === "undefined"
      ? loneChannel()
      : new BroadcastChannel(`tideline:${name}`);
  const early: Message[][] = [];
  channel.onmessage = ({ data }: MessageEvent<Message[]>) => early.push(data);
  const storage = given ?? (await openIndexedDbStorage(name));
  const gated: Storage = {
    ...storage,
    write: (ops) => (toDisk ? storage.write(ops) : Promise.resolve()),
  };
  // One tab at a time checks the schema hash, so two tabs opening together can't clear what
  // the other just wrote. shortcut: tabs on two app versions still clear each other's copy
  // and the leader writes deltas over the cleared store (D14); with per-kind hashes a kind the
  // newer tab cleared reads "not loaded" until it leads (D24). Fix when versions must share a browser.
  const base = await locks.request(`tideline:${name}:open`, {}, () =>
    openLocalStore({ storage: gated, schemaHash, collections }),
  );
  let queue = await openOutbox(gated);
  toDisk = false;

  // Everything sent in one tick goes as one message, so a pull's rows and its outbox change
  // land in a follower together and nothing shows a command twice.
  let batch: Message[] | undefined;
  const post = (message: Message) => {
    if (!batch) {
      batch = [];
      queueMicrotask(() => {
        if (!closed) channel.postMessage(batch);
        batch = undefined;
      });
    }
    batch.push(message);
  };

  // A follower's commands the leader hasn't confirmed on disk yet.
  const waiting = new Map<string, { entry: OutboxEntry; settle: (error?: string) => void }>();
  const answer = (ids: string[], error?: string) => {
    for (const id of ids) waiting.get(id)?.settle(error);
    for (const id of ids) waiting.delete(id);
  };

  // The leader tells followers what it writes and what it holds in full; a follower's reads
  // of what nobody holds go to the leader, which fetches.
  const store: LocalStore = {
    ...base,
    write(change) {
      if (leading) post({ type: "rows", ...change });
      return base.write(change);
    },
    setComplete(kinds) {
      const list = kinds === "all" ? ("all" as const) : [...kinds];
      if (leading) post({ type: "complete", kinds: list });
      base.setComplete(list);
    },
    async addRecords(kind, keys) {
      const dropped = await base.addRecords(kind, keys);
      if (leading) post({ type: "records" });
      return dropped;
    },
    async clearRecords() {
      await base.clearRecords();
      if (leading) post({ type: "records" });
    },
    async reloaded(kind) {
      await base.reloaded(kind);
      if (leading) post({ type: "records" });
    },
    async markReloading(kinds) {
      await base.markReloading(kinds);
      if (leading) post({ type: "records" });
    },
  };
  const unsubscribeMissing = base.onMissing((kind, key) => {
    if (!leading) post({ type: "want", kind, key });
  });

  // Kept here, not on `queue`: a takeover replaces `queue`, and sync's status must still hear.
  const listeners = new Set<() => void>();
  /** Every change to `queue`, in any tab's role, goes through here (Outbox.subscribe). */
  const changed = () => {
    for (const listener of listeners) {
      // One broken subscriber must not hide the change from the rest or lose a save.
      try {
        listener();
      } catch (error) {
        console.error(error);
      }
    }
  };
  const outbox: Outbox = {
    all: () => queue.all(),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(transition) {
      const before = queue.all();
      const next = transition(before);
      if (leading) {
        const saved = queue.update(() => next);
        post({ type: "outbox", queue: next });
        changed();
        return saved;
      }
      // shortcut: a follower only appends (commands.run); changing queued commands
      // (supersede, discard) happens in the leading tab. Forward edits if a follower needs them.
      if (closed) return Promise.reject(new Error("The client is closed."));
      if (next.length < before.length || before.some((e, i) => next[i] !== e))
        return Promise.reject(new Error("Only the syncing tab changes queued commands."));
      const added = next.slice(before.length);
      void queue.update(() => next);
      changed();
      post({ type: "run", entries: added });
      return Promise.all(
        added.map(
          (entry) =>
            new Promise<void>((resolve, reject) =>
              waiting.set(entry.command.id, {
                entry,
                settle: (error) => (error ? reject(new Error(error)) : resolve()),
              }),
            ),
        ),
      ).then(() => {});
    },
  };

  // The status every tab shows: its own network and outbox copy, the leader's last error,
  // which the leader sends on each change and to each new tab (after a 426 no change comes).
  let lastError: unknown;
  const status = (): SyncStatus =>
    statusOf(network.online(), sendable(queue.all()).length, lastError);
  let current = status();
  const statusListeners = new Set<() => void>();
  const report = () => {
    const next = status();
    if (
      next.online === current.online &&
      next.pending === current.pending &&
      next.error === current.error
    )
      return;
    current = next;
    for (const listener of statusListeners) {
      try {
        listener();
      } catch (error) {
        console.error(error);
      }
    }
  };
  const setError = (next: unknown) => {
    lastError = next;
    report();
  };
  // Plain fields: an error object may not survive the channel.
  const plain = (error: unknown): PlainError =>
    error instanceof SyncError
      ? {
          message: error.message,
          status: error.status,
          code: error.code,
          supported: error.supported,
        }
      : { message: String(error) };
  const postError = () =>
    post({ type: "error", error: lastError === undefined ? undefined : plain(lastError) });

  // Prefetches still loading, and keys the server refused (never fetched again), by set.
  const loadKey = (kind: string, key?: Key) => `${kind} ${key ? keyString(key) : ""}`;
  const loads = new Map<string, { promise: Promise<void>; fail: (error: unknown) => void }>();
  const refusals = new Map<string, unknown>();
  // One rejected promise per refused set: a suspended render sees it settle once, then throws.
  const refused = new Map<string, Promise<void>>();
  const refuse = (k: string, error: unknown) => {
    let promise = refused.get(k);
    if (!promise) refused.set(k, (promise = Promise.reject(error)));
    return promise;
  };
  const fetchFailed = (asks: { kind: string; key: Key }[], error: unknown) => {
    for (const { kind, key } of asks) {
      const k = loadKey(kind, key);
      if (error instanceof SyncError && error.code === "invalid_request") refusals.set(k, error);
      loads.get(k)?.fail(error);
    }
  };
  const tellFailed = (asks: { kind: string; key: Key }[], error: unknown) => {
    fetchFailed(asks, error);
    post({ type: "failed", asks, error: plain(error) });
  };
  listeners.add(report);
  const unsubscribeNetwork = network.subscribe(report);

  const commands = openCommands({ store, outbox, appliers });
  /** Set whenever this tab leads. */
  let loop: Promise<Sync> | undefined;
  const syncNow = () => loop?.then((l) => l.sync()) ?? Promise.resolve();

  const receive = (data: Message[]) => {
    for (const message of data) {
      if (leading) {
        if (message.type === "sync") void syncNow().catch(() => {});
        // Read here too: a key this tab doesn't hold either starts its fetch.
        if (message.type === "want") {
          store.collection(message.kind).read(message.key);
          const refusal = refusals.get(loadKey(message.kind, message.key));
          if (refusal) tellFailed([message], refusal);
        }
        if (message.type === "hello") postError();
        if (message.type !== "run") continue;
        const have = new Set(queue.all().map((e) => e.command.id));
        const ids = message.entries.map((e) => e.command.id);
        // A resend after a handover may repeat a command the leader already has.
        const fresh = message.entries.filter((e) => !have.has(e.command.id));
        // A failed disk write still leaves the command in memory, pushed like the rest
        // (Outbox.update); the follower's run rejects as this tab's own would, so it isn't
        // taken as durable.
        outbox
          .update((q) => [...q, ...fresh])
          .then(
            () => post({ type: "ran", ids }),
            (error: unknown) => post({ type: "ran", ids, error: String(error) }),
          );
        commands.rebase();
        continue;
      }
      if (message.type === "rows") void base.write({ put: message.put, delete: message.delete });
      if (message.type === "complete") base.setComplete(message.kinds);
      // The leader wrote its records (and any eviction), or a kind it pulled again, to disk.
      if (message.type === "records") void base.reload();
      if (message.type === "outbox") {
        // Keep this tab's own commands the leader hasn't taken yet.
        const ids = new Set(message.queue.map((e) => e.command.id));
        const own = [...waiting.values()].map((w) => w.entry).filter((e) => !ids.has(e.command.id));
        void queue.update(() => [...message.queue, ...own]);
        changed();
        commands.rebase();
      }
      if (message.type === "error") setError(message.error && revive(message.error));
      if (message.type === "failed") fetchFailed(message.asks, revive(message.error));
      if (message.type === "ran") answer(message.ids, message.error);
      // A new leader missed what was sent to the old one.
      if (message.type === "leader" && waiting.size)
        post({ type: "run", entries: [...waiting.values()].map((w) => w.entry) });
    }
  };
  channel.onmessage = ({ data }: MessageEvent<Message[]>) => receive(data);
  for (const data of early) receive(data);
  post({ type: "hello" });

  async function lead() {
    // Disk holds the old leader's last word, broadcast or not (it closed or crashed mid-tick).
    // Followers' commands sent meanwhile are lost to the channel; they resend on "leader".
    // close() may come at any await: past one, stop before taking anything over.
    await base.reload();
    if (closed) return;
    const read = await openOutbox(gated);
    if (closed) return;
    queue = read;
    leading = toDisk = true;
    const onDisk = new Set(queue.all().map((e) => e.command.id));
    const own = [...waiting.values()].map((w) => w.entry).filter((e) => !onDisk.has(e.command.id));
    const saved = queue.update((q) => [...q, ...own]);
    changed();
    commands.rebase();
    for (const { settle } of waiting.values())
      saved.then(
        () => settle(),
        (e) => settle(String(e)),
      );
    waiting.clear();
    post({ type: "leader" });
    post({ type: "outbox", queue: queue.all() });
    loop = openSync({
      url,
      scopes,
      collections,
      headers,
      storage: gated,
      store,
      outbox,
      commands,
      fetch,
      network,
      batchMs,
      onFetchFailed: tellFailed,
    });
    try {
      const sync = await loop;
      if (closed) return;
      const follow = () => {
        const { error: next } = sync.status();
        if (next === lastError) return;
        setError(next);
        postError();
      };
      sync.subscribe(follow);
      follow();
    } catch (error) {
      // Give the lock up, and stop writing, so another tab can lead (or this one, retrying).
      leading = toDisk = false;
      loop = undefined;
      console.error(error);
      throw error;
    }
  }

  const closing = new AbortController();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // Aborted by close() while waiting, or lead() failed: ask again after a backoff,
  // so even a lone tab ends up syncing.
  const elect = (attempt: number): void =>
    void locks
      .request(`tideline:${name}`, { signal: closing.signal }, async () => {
        await lead();
        await held;
      })
      .catch(() => {
        if (!closed) setTimeout(() => elect(attempt + 1), retryDelay(attempt));
      });
  elect(0);

  return {
    collections,
    store,
    commands,
    sync() {
      if (leading) return syncNow();
      post({ type: "sync" });
      return Promise.resolve();
    },
    status: () => current,
    subscribe(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    prefetch(kind, key) {
      if (!key && collections[kind]?.load?.mode === "on_demand")
        return refuse(
          loadKey(kind),
          new Error(`An on-demand kind loads by key: give "${kind}" one.`),
        );
      const k = loadKey(kind, key);
      if (refusals.has(k)) return refuse(k, refusals.get(k));
      const pending = loads.get(k);
      if (pending) return pending.promise;
      const collection = store.collection(kind);
      // Reading asks for it: the read is what goes into the batch.
      if (collection.read(key).loaded) return Promise.resolve();
      let fail: (error: unknown) => void = () => {};
      const promise = new Promise<void>((resolve, reject) => {
        const settle = (error?: unknown) => {
          offRows();
          loads.delete(k);
          if (error === undefined) resolve();
          else reject(error);
        };
        const offRows = collection.subscribe(() => collection.read(key).loaded && settle());
        fail = (error) => settle(error ?? new Error("The fetch failed."));
      });
      loads.set(k, { promise, fail });
      return promise;
    },
    leading: () => leading,
    close() {
      if (closed) return;
      // The last tick's changes, before the lock goes.
      if (batch) channel.postMessage(batch);
      closed = true;
      leading = toDisk = false;
      answer([...waiting.keys()], "The client closed before the syncing tab took the command.");
      closing.abort();
      release();
      void loop?.then((l) => l.close()).catch(() => {});
      channel.close();
      storage.close();
      unsubscribeNetwork();
      unsubscribeMissing();
    },
  };
}

/** An error as the leader sent it. */
const revive = ({
  message,
  status,
  code,
  supported,
}: {
  message: string;
  status?: number;
  code?: string;
  supported?: number[];
}) =>
  code === undefined ? new Error(message) : new SyncError(status ?? 0, code, message, supported);
