// The local store (D13, D14): every synced row in memory, persisted through a Storage,
// read synchronously, with a subscription per kind.
import type { Row, RowRef } from "@tideline/protocol";

import type { Storage, StorageOp } from "./storage";

export interface Collection {
  get(id: string): Row | undefined;
  /** The same array until this kind changes, so it can back `useSyncExternalStore`. */
  all(): readonly Row[];
  /** Called after every write that touches this kind. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface LocalStore {
  collection(kind: string): Collection;
  /** Shows at once; the promise settles when the write is on disk. */
  write(change: { put?: Row[]; delete?: RowRef[] }): Promise<void>;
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
    { rows: Map<string, Row>; snapshot?: Row[]; listeners: Set<() => void> }
  >();
  const kindOf = (kind: string) => {
    let entry = kinds.get(kind);
    if (!entry) kinds.set(kind, (entry = { rows: new Map(), listeners: new Set() }));
    return entry;
  };
  for (const row of await storage.getAll<Row>("rows")) kindOf(row.kind).rows.set(row.id, row);

  const collections = new Map<string, Collection>();

  return {
    collection(kind) {
      let collection = collections.get(kind);
      if (!collection) {
        const entry = kindOf(kind);
        collection = {
          get: (id) => entry.rows.get(id),
          all: () => (entry.snapshot ??= [...entry.rows.values()]),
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
      for (const kind of touched) {
        const entry = kindOf(kind);
        entry.snapshot = undefined;
        for (const listener of entry.listeners) {
          // One broken subscriber must not hide the change from the rest or lose `saved`.
          try {
            listener();
          } catch (error) {
            console.error(error);
          }
        }
      }
      return saved;
    },
  };
}
