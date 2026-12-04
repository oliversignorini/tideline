// The local store (D13, D14, D23): synced rows persisted through a Storage, each kind read
// into memory the first time something reads or subscribes to it, then read synchronously,
// with a subscription per kind. It also records which sets it holds in full
// (docs/protocol.md, "Loading").
import type { Row, RowRef } from "@tideline/protocol";

import type { Collections, Load } from "./commands.ts";
import type { Storage, StorageOp } from "./storage.ts";

/** A row by id, or every row whose `data[field]` is `value`. */
export type Key = { id: string } | { field: string; value: string | number | boolean };

/** A read: `loaded` is false until the rows asked for are on hand ("not loaded", not "empty"). */
export interface Read {
  loaded: boolean;
  rows: readonly Row[];
}

export interface Collection {
  get(id: string): Row | undefined;
  /** The same array until this kind changes, so it can back `useSyncExternalStore`. */
  all(): readonly Row[];
  /**
   * Every row of the kind, or those `key` names, pending effects included. The same object
   * until the kind changes. Not loaded until the kind is read from disk and, for an eager or
   * windowed kind, bootstrapped; for an on-demand kind, until `key` is fetched (a read starts
   * that). An on-demand kind read without a key is never loaded: it shows what is held.
   */
  read(key?: Key): Read;
  /** Called after every write that touches this kind. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** Pending commands' local effects, by kind then id; null hides a synced row. */
export type Pending = ReadonlyMap<string, ReadonlyMap<string, Row | null>>;

/** An on-demand set held in full: what was fetched, and when. */
interface SetRecord {
  kind: string;
  key: Key;
  at: number;
}

export interface LocalStore {
  /** What the app reads: synced rows with the pending effects on top. */
  collection(kind: string): Collection;
  /** Writes synced rows (server state). Shows at once; the promise settles when the write is on disk. */
  write(change: { put?: Row[]; delete?: RowRef[] }): Promise<void>;
  /** Reads `kind` from disk, once; settles when it is read. */
  load(kind: string): Promise<void>;
  /** A synced row, without pending effects. Starts reading its kind from disk. */
  synced(kind: string, id: string): Row | undefined;
  /** Whether a pending command shows this row. */
  pending(kind: string, id: string): boolean;
  /** Replaces every pending effect. Memory only: the outbox is what survives a reload. */
  setPending(pending: Pending): void;
  /** Whether every row of an eager or windowed kind is on hand: on disk, read, and bootstrapped. */
  complete(kind: string): boolean;
  /** The sync loop's word on which kinds have bootstrapped; "all" for every kind (a whole
   * scope, caught up). Until it speaks, every kind has. */
  setComplete(kinds: Iterable<string> | "all"): void;
  /** Whether an on-demand set it holds in full has this row. */
  covers(row: Row): boolean;
  /**
   * Records sets of `kind` as held in full, on disk. Past the kind's `max`, drops the sets
   * fetched longest ago and every row no set still holds; returns those rows.
   */
  addRecords(kind: string, keys: Key[]): Promise<RowRef[]>;
  /** Forgets every set held in full: the rows went (a reset, a 403). */
  clearRecords(): Promise<void>;
  /** Called when a read asks for an on-demand key no set holds. Returns the unsubscribe. */
  onMissing(listener: (kind: string, key: Key) => void): () => void;
  /** Called when a kind has been read from disk. Returns the unsubscribe. */
  onLoad(listener: (kind: string) => void): () => void;
  /** Rereads the read kinds and the records from disk, for a tab that takes over writing them (D13). */
  reload(): Promise<void>;
}

const rowKey = (kind: string, id: string) => `${kind}/${id}`;
export const keyString = (key: Key) =>
  "id" in key ? `id:${key.id}` : `field:${key.field}=${JSON.stringify(key.value)}`;
const matches = (key: Key, row: Row) =>
  "id" in key ? row.id === key.id : row.data[key.field] === key.value;
const RECORDS = "records";
/** The rows an on-demand kind keeps when its definition names no `max`. */
const DEFAULT_MAX = 1000;

/**
 * Opens the store. A schemaHash other than the stored one clears every row, cursor and
 * record (the client bootstraps again) and keeps the outbox (D14); so does a change in which
 * kinds are windowed (and by which windows) or on demand. `collections` says how each kind
 * loads; a kind it leaves out is eager.
 */
export async function openLocalStore({
  storage,
  schemaHash,
  collections = {},
}: {
  storage: Storage;
  schemaHash: string;
  collections?: Collections;
}): Promise<LocalStore> {
  // Which kinds hold less than every row: rows held under another mode are cleared like a
  // new schema, since no pull says which of them the new mode leaves out.
  const modes = JSON.stringify(
    Object.entries(collections)
      .flatMap(([kind, { load }]) =>
        load?.mode === "windowed"
          ? [[kind, load.mode, [...load.windows].sort()]]
          : load?.mode === "on_demand"
            ? [[kind, load.mode]]
            : [],
      )
      .sort(),
  );
  if (
    (await storage.get<string>("meta", "schema_hash")) !== schemaHash ||
    ((await storage.get<string>("meta", "load_modes")) ?? "[]") !== modes
  ) {
    await storage.write([
      { type: "clear", store: "rows" },
      { type: "clear", store: "meta" },
      { type: "put", store: "meta", key: "schema_hash", value: schemaHash },
      { type: "put", store: "meta", key: "load_modes", value: modes },
    ]);
  }
  const loadOf = (kind: string): Load =>
    (Object.hasOwn(collections, kind) && collections[kind]!.load) || {};
  const onDemand = (kind: string) => loadOf(kind).mode === "on_demand";

  let records = (await storage.get<SetRecord[]>("meta", RECORDS)) ?? [];
  /** Until the sync loop says otherwise, every kind is bootstrapped (a store used alone). */
  let bootstrapped: Set<string> | undefined;

  interface Kind {
    rows: Map<string, Row>;
    /** unloaded: only on disk. loading: being read; writes meanwhile wait in `queued`. */
    state: "unloaded" | "loading" | "loaded";
    queued: { put: Row[]; delete: string[] }[];
    /** Bumped by each read from disk, so a stale one is dropped. */
    reading: number;
    loadedOnce?: Promise<void>;
    pending?: ReadonlyMap<string, Row | null>;
    snapshot?: Row[];
    reads: Map<string, Read>;
    listeners: Set<() => void>;
  }
  const kinds = new Map<string, Kind>();
  const kindOf = (kind: string) => {
    let entry = kinds.get(kind);
    if (!entry)
      kinds.set(
        kind,
        (entry = {
          rows: new Map(),
          state: "unloaded",
          queued: [],
          reading: 0,
          reads: new Map(),
          listeners: new Set(),
        }),
      );
    return entry;
  };

  const missingListeners = new Set<(kind: string, key: Key) => void>();
  // Sets asked for and not yet held: told again to a listener that comes later (a tab that
  // starts syncing after its first reads), since a read is cached and asks only once.
  const asked = new Map<string, { kind: string; key: Key }>();
  const loadListeners = new Set<(kind: string) => void>();
  const tell = <A extends unknown[]>(listeners: Iterable<(...args: A) => void>, ...args: A) => {
    for (const listener of listeners) {
      // One broken subscriber must not hide the change from the rest or lose a save.
      try {
        listener(...args);
      } catch (error) {
        console.error(error);
      }
    }
  };

  const changed = (touched: Iterable<string>) => {
    for (const kind of touched) {
      const entry = kindOf(kind);
      entry.snapshot = undefined;
      entry.reads.clear();
      tell(entry.listeners);
    }
  };

  /** Reads `kind` from disk unless it is read or being read. */
  function load(kind: string, again = false): Promise<void> {
    const entry = kindOf(kind);
    if (entry.state !== "unloaded" && !again) return entry.loadedOnce!;
    // Writes made while reading wait, so a read that began before them can't undo them.
    entry.state = "loading";
    const reading = ++entry.reading;
    const read = storage.getAll<Row>("rows", `${kind}/`).then((rows) => {
      if (reading !== entry.reading) return;
      // shortcut: a driver that ignores the prefix still works, reading every row per kind;
      // give each driver a prefix read before relying on lazy loading with it.
      entry.rows = new Map(rows.filter((r) => r.kind === kind).map((r) => [r.id, r]));
      for (const op of entry.queued.splice(0)) {
        for (const row of op.put) entry.rows.set(row.id, row);
        for (const id of op.delete) entry.rows.delete(id);
      }
      entry.state = "loaded";
      changed([kind]);
      tell(loadListeners, kind);
    });
    entry.loadedOnce ??= read;
    // A failed read leaves the kind unread, so the next use tries again.
    read.catch((error: unknown) => {
      console.error(error);
      if (reading !== entry.reading) return;
      entry.state = "unloaded";
      entry.loadedOnce = undefined;
      entry.queued = [];
    });
    return read;
  }

  const covered = (kind: string, key: Key) =>
    records.some((r) => r.kind === kind && keyString(r.key) === keyString(key)) ||
    ("id" in key && kindOf(kind).rows.has(key.id));

  const views = new Map<string, Collection>();

  const store: LocalStore = {
    collection(kind) {
      let collection = views.get(kind);
      if (collection) return collection;
      const entry = kindOf(kind);
      const all = () => {
        void load(kind);
        if (entry.snapshot) return entry.snapshot;
        const merged = new Map<string, Row | null>(entry.rows);
        for (const [id, row] of entry.pending ?? []) merged.set(id, row);
        return (entry.snapshot = [...merged.values()].filter((row) => row !== null));
      };
      collection = {
        get(id) {
          void load(kind);
          const pending = entry.pending?.get(id);
          return pending === undefined ? entry.rows.get(id) : (pending ?? undefined);
        },
        all,
        read(key) {
          const rows = all();
          const k = key ? keyString(key) : "";
          const cached = entry.reads.get(k);
          if (cached) return cached;
          const onDisk = entry.state === "loaded";
          let loaded = onDisk && store.complete(kind);
          // A windowed kind can't tell a key outside its windows from one that isn't there:
          // only a row it holds by id is known.
          if (key && loadOf(kind).mode === "windowed")
            loaded &&= "id" in key && rows.some((r) => r.id === key.id);
          if (onDemand(kind)) {
            loaded = !!key && covered(kind, key) && onDisk;
            // A set no record holds is fetched; a row by id waits for the disk first.
            const missing = () => {
              if (!key || covered(kind, key)) return;
              asked.set(`${kind} ${keyString(key)}`, { kind, key });
              tell(missingListeners, kind, key);
            };
            if (onDisk || !(key && "id" in key)) missing();
            else load(kind).then(missing, () => {});
          }
          const read = { loaded, rows: key ? rows.filter((r) => matches(key, r)) : rows };
          entry.reads.set(k, read);
          return read;
        },
        subscribe(listener) {
          void load(kind);
          entry.listeners.add(listener);
          return () => entry.listeners.delete(listener);
        },
      };
      views.set(kind, collection);
      return collection;
    },

    write({ put = [], delete: deleted = [] }) {
      const ops: StorageOp[] = [];
      const byKind = new Map<string, { put: Row[]; delete: string[] }>();
      const opOf = (kind: string) => {
        let op = byKind.get(kind);
        if (!op) byKind.set(kind, (op = { put: [], delete: [] }));
        return op;
      };
      for (const row of put) {
        opOf(row.kind).put.push(row);
        ops.push({ type: "put", store: "rows", key: rowKey(row.kind, row.id), value: row });
      }
      for (const { kind, id } of deleted) {
        opOf(kind).delete.push(id);
        ops.push({ type: "delete", store: "rows", key: rowKey(kind, id) });
      }
      // A kind not read yet is only on disk. One being read shows them now and again once
      // the read lands, so a read that began before them can't undo them.
      for (const [kind, op] of byKind) {
        const entry = kindOf(kind);
        if (entry.state === "loading") entry.queued.push(op);
        if (entry.state === "unloaded") continue;
        for (const row of op.put) entry.rows.set(row.id, row);
        for (const id of op.delete) entry.rows.delete(id);
      }
      const saved = storage.write(ops);
      changed(byKind.keys());
      return saved;
    },

    load: (kind) => load(kind),

    synced(kind, id) {
      void load(kind);
      return kinds.get(kind)?.rows.get(id);
    },

    pending: (kind, id) => kinds.get(kind)?.pending?.get(id) != null,

    setPending(pending) {
      const touched = new Set(pending.keys());
      for (const [kind, entry] of kinds) {
        if (entry.pending?.size) touched.add(kind);
        entry.pending = undefined;
      }
      for (const [kind, rows] of pending) kindOf(kind).pending = rows;
      changed(touched);
    },

    complete: (kind) =>
      kindOf(kind).state === "loaded" &&
      !onDemand(kind) &&
      (bootstrapped === undefined || bootstrapped.has(kind)),

    setComplete(next) {
      const before = bootstrapped;
      bootstrapped = next === "all" ? undefined : new Set(next);
      const has = (set: Set<string> | undefined, kind: string) => set?.has(kind) ?? true;
      const flipped = new Set<string>();
      for (const kind of kinds.keys())
        if (has(before, kind) !== has(bootstrapped, kind)) flipped.add(kind);
      changed(flipped);
    },

    covers: (row) => records.some((r) => r.kind === row.kind && matches(r.key, row)),

    async addRecords(kind, keys) {
      const fresh = new Set(keys.map(keyString));
      const at = Date.now();
      records = [
        ...records.filter((r) => r.kind !== kind || !fresh.has(keyString(r.key))),
        ...keys.map((key) => ({ kind, key, at })),
      ];
      const how = loadOf(kind);
      const max = how.mode === "on_demand" ? (how.max ?? DEFAULT_MAX) : undefined;
      let dropped: RowRef[] = [];
      if (max !== undefined) {
        await load(kind);
        const entry = kindOf(kind);
        // shortcut: each dropped set scans the kind's rows; fine for a few thousand rows, index
        // rows by set if `max` grows past that.
        const mine = records.filter((r) => r.kind === kind).sort((a, b) => a.at - b.at);
        // Oldest first, never the sets just fetched.
        while (entry.rows.size - dropped.length > max && mine.length > keys.length) {
          const gone = mine.shift()!;
          records = records.filter((r) => r !== gone);
          const left = new Set(dropped.map((r) => r.id));
          dropped = [
            ...dropped,
            ...[...entry.rows.values()].filter(
              (row) => !left.has(row.id) && matches(gone.key, row) && !store.covers(row),
            ),
          ];
        }
      }
      for (const [k, ask] of asked) if (covered(ask.kind, ask.key)) asked.delete(k);
      const saved = storage.write([{ type: "put", store: "meta", key: RECORDS, value: records }]);
      const refs = dropped.map(({ kind: k, id, version }) => ({ kind: k, id, version }));
      await Promise.all([saved, refs.length ? store.write({ delete: refs }) : undefined]);
      changed([kind]);
      return refs;
    },

    async clearRecords() {
      const touched = new Set(records.map((r) => r.kind));
      records = [];
      await storage.write([{ type: "delete", store: "meta", key: RECORDS }]);
      changed(touched);
    },

    onMissing(listener) {
      missingListeners.add(listener);
      for (const [k, { kind, key }] of asked)
        if (covered(kind, key)) asked.delete(k);
        else tell([listener], kind, key);
      return () => missingListeners.delete(listener);
    },

    onLoad(listener) {
      loadListeners.add(listener);
      return () => loadListeners.delete(listener);
    },

    async reload() {
      records = (await storage.get<SetRecord[]>("meta", RECORDS)) ?? [];
      const read = [...kinds].filter(([, entry]) => entry.state !== "unloaded");
      await Promise.all(read.map(([kind]) => load(kind, true)));
      changed(kinds.keys());
    },
  };
  return store;
}
