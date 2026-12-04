// The local store (D13, D14): every synced row in memory, persisted through a Storage,
// read synchronously, with a subscription per kind.
import type { Row, RowRef } from "@tideline/protocol";

import type { Storage, StorageOp } from "./storage.ts";

export interface Collection {
  get(id: string): Row | undefined;
  /** The same array until this kind changes, so it can back `useSyncExternalStore`. */
  all(): readonly Row[];
  /** Called after every write that touches this kind. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** Pending commands' local effects, by kind then id; null hides a synced row. */
export type Pending = ReadonlyMap<string, ReadonlyMap<string, Row | null>>;

export interface LocalStore {
  /** What the app reads: synced rows with the pending effects on top. */
  collection(kind: string): Collection;
  /** Writes synced rows (server state). Shows at once; the promise settles when the write is on disk. */
  write(change: { put?: Row[]; delete?: RowRef[] }): Promise<void>;
  /** A synced row, without pending effects. */
  synced(kind: string, id: string): Row | undefined;
  /** Replaces every pending effect. Memory only: the outbox is what survives a reload. */
  setPending(pending: Pending): void;
  /** Rereads the synced rows from disk, for a tab that takes over writing them (D13). */
  reload(): Promise<void>;
}

const rowKey = (kind: string, id: string) => `${kind}/${id}`;

/**
 * Opens the store. A schemaHash other than the stored one clears every row and cursor
 * (the client bootstraps again) and keeps the outbox (D14).
 */
export async function openLocalStore({
  storage,
  schemaHash,
}: {
  storage: Storage;
  schemaHash: string;
}): Promise<LocalStore> {
  if ((await storage.get<string>("meta", "schema_hash")) !== schemaHash) {
    await storage.write([
      { type: "clear", store: "rows" },
      { type: "clear", store: "meta" },
      { type: "put", store: "meta", key: "schema_hash", value: schemaHash },
    ]);
  }

  const kinds = new Map<
    string,
    {
      rows: Map<string, Row>;
      pending?: ReadonlyMap<string, Row | null>;
      snapshot?: Row[];
      listeners: Set<() => void>;
    }
  >();
  const kindOf = (kind: string) => {
    let entry = kinds.get(kind);
    if (!entry) kinds.set(kind, (entry = { rows: new Map(), listeners: new Set() }));
    return entry;
  };
  for (const row of await storage.getAll<Row>("rows")) kindOf(row.kind).rows.set(row.id, row);

  const collections = new Map<string, Collection>();

  const changed = (kinds: Iterable<string>) => {
    for (const kind of kinds) {
      const entry = kindOf(kind);
      entry.snapshot = undefined;
      for (const listener of entry.listeners) {
        // One broken subscriber must not hide the change from the rest or lose a save.
        try {
          listener();
        } catch (error) {
          console.error(error);
        }
      }
    }
  };

  return {
    collection(kind) {
      let collection = collections.get(kind);
      if (!collection) {
        const entry = kindOf(kind);
        collection = {
          get(id) {
            const pending = entry.pending?.get(id);
            return pending === undefined ? entry.rows.get(id) : (pending ?? undefined);
          },
          all() {
            if (entry.snapshot) return entry.snapshot;
            const merged = new Map<string, Row | null>(entry.rows);
            for (const [id, row] of entry.pending ?? []) merged.set(id, row);
            return (entry.snapshot = [...merged.values()].filter((row) => row !== null));
          },
          subscribe(listener) {
            entry.listeners.add(listener);
            return () => entry.listeners.delete(listener);
          },
        };
        collections.set(kind, collection);
      }
      return collection;
    },

    write({ put = [], delete: deleted = [] }) {
      const ops: StorageOp[] = [];
      const touched = new Set<string>();
      for (const row of put) {
        kindOf(row.kind).rows.set(row.id, row);
        ops.push({ type: "put", store: "rows", key: rowKey(row.kind, row.id), value: row });
        touched.add(row.kind);
      }
      for (const { kind, id } of deleted) {
        kindOf(kind).rows.delete(id);
        ops.push({ type: "delete", store: "rows", key: rowKey(kind, id) });
        touched.add(kind);
      }
      const saved = storage.write(ops);
      changed(touched);
      return saved;
    },

    synced: (kind, id) => kinds.get(kind)?.rows.get(id),

    setPending(pending) {
      const touched = new Set(pending.keys());
      for (const [kind, entry] of kinds) {
        if (entry.pending?.size) touched.add(kind);
        entry.pending = undefined;
      }
      for (const [kind, rows] of pending) kindOf(kind).pending = rows;
      changed(touched);
    },

    async reload() {
      const rows = await storage.getAll<Row>("rows");
      const touched = new Set(kinds.keys());
      for (const entry of kinds.values()) entry.rows = new Map();
      for (const row of rows) {
        kindOf(row.kind).rows.set(row.id, row);
        touched.add(row.kind);
      }
      changed(touched);
    },
  };
}
