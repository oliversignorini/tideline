// The notes demo the conformance suite needs (docs/protocol.md, "Conformance"), on the Drizzle adapter.
import { and, eq, inArray } from "drizzle-orm";

import { CommandError, createTideline, recordChange, type Db } from "@tideline/drizzle";

import { notes } from "./schema.ts";

/** Bearer token → scopes. ann reads and writes a, bob reads and writes b, cat only reads both. */
const READS: Record<string, string[]> = { ann: ["a"], bob: ["b"], cat: ["a", "b"] };
const WRITES: Record<string, string[]> = { ann: ["a"], bob: ["b"] };
const allows = (table: Record<string, string[]>) => (user: string, scope: string) =>
  Object.hasOwn(table, user) && table[user]!.includes(scope);

const where = (scope: string, id: string) => and(eq(notes.id, id), eq(notes.scope, scope));

export function createDemo(db: Db) {
  return createTideline({
    db,
    authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
    canRead: allows(READS),
    canWrite: allows(WRITES),
    rows: async (tx, scope, kind, ids) =>
      kind !== "note"
        ? []
        : (
            await tx
              .select()
              .from(notes)
              .where(and(eq(notes.scope, scope), inArray(notes.id, ids)))
          ).map(({ id, title }) => ({ id, data: { title } })),
    commands: {
      "notes.create": async (tx, { id, title }, { scope }) => {
        await tx.insert(notes).values({ id: String(id), scope, title: String(title) });
        await recordChange(tx, { scope, kind: "note", id: String(id) });
        return { id };
      },
      "notes.rename": async (tx, { id, title }, { scope }) => {
        const renamed = await tx
          .update(notes)
          .set({ title: String(title) })
          .where(where(scope, String(id)))
          .returning();
        if (!renamed.length) throw new CommandError("not_found", "No such note.");
        await recordChange(tx, { scope, kind: "note", id: String(id) });
      },
      "notes.delete": async (tx, { id }, { scope }) => {
        if (
          !(
            await tx
              .delete(notes)
              .where(where(scope, String(id)))
              .returning()
          ).length
        )
          return;
        await recordChange(tx, { scope, kind: "note", id: String(id), deleted: true });
      },
    },
  });
}
