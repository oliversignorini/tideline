// The storage drivers the store and outbox tests run on. SQLite runs on node:sqlite behind
// the async shape expo-sqlite's SQLiteDatabase has, a file per name so a reopen rereads disk.
import "fake-indexeddb/auto";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import {
  openIndexedDbStorage,
  openSqliteStorage,
  type SqliteDatabase,
  type Storage,
} from "../index";

const dir = mkdtempSync(join(tmpdir(), "tideline-sqlite-"));

function expoShaped(db: DatabaseSync): SqliteDatabase {
  return {
    execAsync: async (sql) => void db.exec(sql),
    runAsync: async (sql, ...params) => db.prepare(sql).run(...(params as SQLInputValue[])),
    getFirstAsync: async <T>(sql: string, ...params: string[]) =>
      (db.prepare(sql).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(sql: string, ...params: string[]) =>
      db.prepare(sql).all(...params) as T[],
    closeSync: () => db.close(),
  };
}

export interface Driver {
  name: string;
  open(name: string): Promise<Storage>;
  /** A value this driver can't store, so a write holding it fails. */
  unstorable: unknown;
}

export const drivers: Driver[] = [
  { name: "IndexedDB", open: openIndexedDbStorage, unstorable: () => 0 },
  {
    name: "SQLite",
    open: (name) => openSqliteStorage(expoShaped(new DatabaseSync(join(dir, `${name}.db`)))),
    unstorable: 1n, // values are stored as JSON, which has no BigInt
  },
];
