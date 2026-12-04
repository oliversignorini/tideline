// The Expo SQLite driver (D13): the same Storage as IndexedDB, on a database the app opens
// with expo-sqlite. Every store lives in one key/value table; values are JSON.
import { refuseUndefined, type Storage } from "./storage.ts";

/** The part of expo-sqlite's `SQLiteDatabase` this driver uses. */
export interface SqliteDatabase {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, ...params: (string | null)[]): Promise<unknown>;
  getFirstAsync<T>(source: string, ...params: string[]): Promise<T | null>;
  getAllAsync<T>(source: string, ...params: string[]): Promise<T[]>;
  closeSync(): void;
}

const TABLE = "tideline_storage";

// IndexedDB refuses what it can't clone; JSON would drop these silently, so refuse them too.
const json = (value: unknown) =>
  JSON.stringify(value, (_, v: unknown) => {
    if (typeof v === "function" || typeof v === "symbol")
      throw new TypeError(`can't store a ${typeof v}`);
    return v;
  });

/** Give it a database of its own (`openDatabaseAsync("tideline.db")`): a write is a
 * BEGIN..COMMIT on the connection, so an app transaction open on it would break that. */
export async function openSqliteStorage(db: SqliteDatabase): Promise<Storage> {
  await db.execAsync(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (store, key))`,
  );

  // One call at a time on the connection: a read must not see a write's BEGIN..COMMIT half done,
  // and two writes must not open nested transactions.
  let last: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = last.then(run, run);
    last = next.catch(() => {});
    return next;
  };

  return {
    oneProcess: true,
    get: (store, key) =>
      serial(async () => {
        const row = await db.getFirstAsync<{ value: string }>(
          `SELECT value FROM ${TABLE} WHERE store = ? AND key = ?`,
          store,
          key,
        );
        return row ? JSON.parse(row.value) : undefined;
      }),
    getAll: (store, prefix) =>
      serial(async () => {
        // A prefix is a range on the key, so the primary key answers it: from the prefix up to
        // the prefix with its last character raised by one (no wildcards to escape).
        const rows = await db.getAllAsync<{ value: string }>(
          !prefix
            ? `SELECT value FROM ${TABLE} WHERE store = ? ORDER BY key`
            : `SELECT value FROM ${TABLE} WHERE store = ? AND key >= ? AND key < ? ORDER BY key`,
          store,
          ...(!prefix
            ? []
            : [
                prefix,
                prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1),
              ]),
        );
        return rows.map((row) => JSON.parse(row.value));
      }),
    write: (ops) =>
      serial(async () => {
        if (ops.length === 0) return;
        // Encoded before BEGIN: a value that can't be stored fails the write with nothing written.
        refuseUndefined(ops);
        const values = ops.map((op) => (op.type === "put" ? json(op.value) : null));
        await db.execAsync("BEGIN");
        try {
          for (const [i, op] of ops.entries()) {
            if (op.type === "put")
              await db.runAsync(
                `INSERT OR REPLACE INTO ${TABLE} (store, key, value) VALUES (?, ?, ?)`,
                op.store,
                op.key,
                values[i]!,
              );
            else if (op.type === "delete")
              await db.runAsync(
                `DELETE FROM ${TABLE} WHERE store = ? AND key = ?`,
                op.store,
                op.key,
              );
            else await db.runAsync(`DELETE FROM ${TABLE} WHERE store = ?`, op.store);
          }
          await db.execAsync("COMMIT");
        } catch (error) {
          await db.execAsync("ROLLBACK").catch(() => {}); // the op's own error is the one to report
          throw error;
        }
      }),
    // After every queued call, so a write in flight still lands.
    close: () => void serial(async () => db.closeSync()).catch(console.error),
  };
}
