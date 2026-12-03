// tideline's tables. The host app adds them to its Drizzle schema, so its own migrations create them.
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  json,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";

import type { Receipt } from "@tideline/protocol";

/** One per scope: its last `seq`, and its epoch. `recordChange` locks it until the writer commits. */
export const tidelineCounters = pgTable("tideline_counters", {
  scope: text().primaryKey(),
  lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
  epoch: text()
    .notNull()
    .default(sql`gen_random_uuid()::text`),
});

/** The change log: one entry per committed change to a row, tombstones included (D7). */
export const tidelineChanges = pgTable(
  "tideline_changes",
  {
    scope: text().notNull(),
    seq: bigint({ mode: "number" }).notNull(),
    kind: text().notNull(),
    objectId: uuid("object_id").notNull(),
    version: integer().notNull(),
    /** A tombstone: the change deleted the row. */
    deleted: boolean().notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.seq] }),
    index("tideline_changes_object").on(t.scope, t.kind, t.objectId),
  ],
);

/** A command's first receipt, keyed by its id, written with its writes. `json`, not `jsonb`: a replay answers it byte for byte. */
export const tidelineReceipts = pgTable("tideline_receipts", {
  commandId: uuid("command_id").primaryKey(),
  scope: text().notNull(),
  receipt: json().$type<Receipt>().notNull(),
});
