// The demo's tables: its notes, plus tideline's, so `drizzle-kit push` creates both.
import { pgTable, text, uuid } from "drizzle-orm/pg-core";

export * from "@tideline/drizzle/schema";

export const notes = pgTable("notes", {
  id: uuid().primaryKey(),
  scope: text().notNull(),
  title: text().notNull(),
});
