import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { openSqliteStorage, type SqliteDatabase } from "./index";
import { drivers } from "./test-fixture/drivers";

describe.each(drivers)("$name storage", (driver) => {
  it("refuses a put of undefined, writing nothing of the batch", async () => {
    const storage = await driver.open(`storage-undefined-${driver.name}`);
    await expect(
      storage.write([
        { type: "put", store: "meta", key: "a", value: 1 },
        { type: "put", store: "meta", key: "b", value: undefined },
      ]),
    ).rejects.toThrow("can't store undefined at meta/b");
    expect(await storage.get("meta", "a")).toBeUndefined();
    storage.close();
  });
});

describe("SQLite storage", () => {
  it("reads a kind's rows by a range on the primary key, not a scan", async () => {
    const db = new DatabaseSync(":memory:");
    const reads: [string, string[]][] = [];
    const shaped: SqliteDatabase = {
      execAsync: async (sql) => void db.exec(sql),
      runAsync: async (sql, ...params) => db.prepare(sql).run(...params),
      getFirstAsync: async <T>(sql: string, ...params: string[]) =>
        (db.prepare(sql).get(...params) as T | undefined) ?? null,
      getAllAsync: async <T>(sql: string, ...params: string[]) => {
        reads.push([sql, params]);
        return db.prepare(sql).all(...params) as T[];
      },
      closeSync: () => db.close(),
    };
    const storage = await openSqliteStorage(shaped);
    await storage.write([
      { type: "put", store: "rows", key: "note/1", value: 1 },
      { type: "put", store: "rows", key: "note0/1", value: 2 },
      { type: "put", store: "rows", key: "task/1", value: 3 },
    ]);
    expect(await storage.getAll("rows", "note/")).toEqual([1]);

    const [sql, params] = reads[0]!;
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(" | ")).toMatch(
      /USING .*INDEX .*\(store=\? AND key>\? AND key<\?\)/,
    );
    storage.close();
  });
});
