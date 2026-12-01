// The notes demo the conformance suite needs (docs/protocol.md, "Conformance"), on the Drizzle adapter.
import { and, eq, inArray } from "drizzle-orm";

import { createTideline, recordChange, type Db, type Tx } from "@tideline/drizzle";
import type { Command, Receipt } from "@tideline/protocol";

import { notes } from "./schema.ts";

/** Bearer token → scopes. ann reads and writes a, bob reads and writes b, cat only reads both. */
const READS: Record<string, string[]> = { ann: ["a"], bob: ["b"], cat: ["a", "b"] };
const WRITES: Record<string, string[]> = { ann: ["a"], bob: ["b"] };
const allows = (table: Record<string, string[]>) => (user: string, scope: string) =>
  Object.hasOwn(table, user) && table[user]!.includes(scope);
const authenticate = (req: Request) =>
  req.headers.get("authorization")?.replace(/^Bearer /, "") || null;

class Rejected extends Error {}

/** The notes commands, each in the caller's transaction, recording its change. */
async function runNote(tx: Tx, scope: string, { name, args }: Command) {
  const id = String(args.id);
  const where = and(eq(notes.id, id), eq(notes.scope, scope));
  if (name === "notes.create") {
    await tx.insert(notes).values({ id, scope, title: String(args.title) });
  } else if (name === "notes.rename") {
    const renamed = await tx
      .update(notes)
      .set({ title: String(args.title) })
      .where(where)
      .returning();
    if (!renamed.length) throw new Rejected("not_found");
  } else if (name === "notes.delete") {
    if (!(await tx.delete(notes).where(where).returning()).length) return {};
  } else throw new Rejected("unknown_command");
  const deleted = name === "notes.delete";
  const { seq } = await recordChange(tx, { scope, kind: "note", id, deleted });
  return { seq, result: name === "notes.create" ? { id } : undefined };
}

/**
 * shortcut: a stand-in push so the pull checks have data to read. No receipts, replays, version
 * checks or limits; the adapter's push replaces it in #22.
 */
async function standInPush(db: Db, req: Request): Promise<Response> {
  const user = authenticate(req);
  if (!user)
    return Response.json({ error: { code: "unauthenticated", message: "" } }, { status: 401 });
  const { scope, commands } = (await req.json()) as { scope: string; commands: Command[] };
  if (!allows(WRITES)(user, scope))
    return Response.json({ error: { code: "scope_forbidden", message: "" } }, { status: 403 });
  const results: Receipt[] = [];
  for (const c of commands) {
    try {
      const { seq, result } = await db.transaction((tx) => runNote(tx, scope, c));
      results.push({ id: c.id, status: "accepted", seq: seq ?? 0, ...(result && { result }) });
    } catch (e) {
      if (!(e instanceof Rejected)) throw e;
      results.push({ id: c.id, status: "rejected", code: e.message });
    }
  }
  return Response.json({ results });
}

export function createDemo(db: Db) {
  const { GET } = createTideline({
    db,
    authenticate,
    canRead: allows(READS),
    rows: async (tx, scope, kind, ids) =>
      kind !== "note"
        ? []
        : (
            await tx
              .select()
              .from(notes)
              .where(and(eq(notes.scope, scope), inArray(notes.id, ids)))
          ).map(({ id, title }) => ({ id, data: { title } })),
  });
  return { GET, POST: (req: Request) => standInPush(db, req) };
}
