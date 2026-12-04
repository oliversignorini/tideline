// The storage interface (D13): what the browser core keeps on disk. IndexedDB here;
// the Expo SQLite driver (`sqlite.ts`) implements the same four calls.

/** `rows`: synced rows. `meta`: the schema hash and sync cursors. `outbox`: pending commands. */
export type StoreName = "rows" | "meta" | "outbox";

export type StorageOp =
  | { type: "put"; store: StoreName; key: string; value: unknown }
  | { type: "delete"; store: StoreName; key: string }
  | { type: "clear"; store: StoreName };

export interface Storage {
  get<T>(store: StoreName, key: string): Promise<T | undefined>;
  /** Every value, or with `prefix` those whose key starts with it (a kind's rows: `note/`). */
  getAll<T>(store: StoreName, prefix?: string): Promise<T[]>;
  /** Applies every op or none. */
  write(ops: StorageOp[]): Promise<void>;
  close(): void;
  /** Only one process ever opens this database (the Expo SQLite driver), so openClient
   * leads at once with no Web Locks. Left out, it needs Web Locks to pick one leader. */
  oneProcess?: boolean;
}

const STORES: StoreName[] = ["rows", "meta", "outbox"];

/** IndexedDB would keep it and SQLite's NOT NULL refuse it; both refuse it here, before
 * anything is written. Delete the key instead. */
export function refuseUndefined(ops: StorageOp[]) {
  for (const op of ops)
    if (op.type === "put" && op.value === undefined)
      throw new TypeError(`can't store undefined at ${op.store}/${op.key}`);
}

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export async function openIndexedDbStorage(name: string): Promise<Storage> {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    for (const store of STORES) open.result.createObjectStore(store);
  };
  const db = await done(open);

  const read = <T>(store: StoreName, run: (s: IDBObjectStore) => IDBRequest<T>) =>
    done(run(db.transaction(store, "readonly").objectStore(store)));

  return {
    get: (store, key) => read(store, (s) => s.get(key)),
    getAll: (store, prefix) =>
      read(store, (s) =>
        s.getAll(
          prefix === undefined
            ? undefined
            : IDBKeyRange.bound(prefix, prefix + String.fromCharCode(0xffff)),
        ),
      ),
    async write(ops) {
      if (ops.length === 0) return; // a transaction over no stores throws
      refuseUndefined(ops);
      const tx = db.transaction([...new Set(ops.map((op) => op.store))], "readwrite");
      const committed = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("storage write aborted"));
      });
      committed.catch(() => {}); // the caller sees the op's own error below instead
      try {
        for (const op of ops) {
          const s = tx.objectStore(op.store);
          if (op.type === "put") s.put(op.value, op.key);
          else if (op.type === "delete") s.delete(op.key);
          else s.clear();
        }
      } catch (error) {
        // An op that throws (an uncloneable value) must not let the earlier ops commit.
        tx.abort();
        throw error;
      }
      return committed;
    },
    close: () => db.close(),
  };
}
