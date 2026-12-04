// lib/tideline/server.ts as `tideline init` wrote it into skiff, with the three hooks filled and
// skiff's notes as the synced kind (e2e/skiff.test.ts copies it in).
import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { CommandError, createTideline, recordChange } from "@tideline/drizzle";
import { getAuthedUser, type AuthedUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { notes } from "@/lib/db/schema";

export type User = AuthedUser;

const id = (args: Record<string, unknown>) => {
  if (typeof args.id !== "string") throw new CommandError("invalid_args", "Needs an id.");
  return args.id;
};

export function createSync(
  db = getDb(),
  authenticate = (req: Request) => getAuthedUser(req).catch(() => null),
) {
  return createTideline<User>({
    db,
    authenticate,
    canRead: async (user, scope) => scope === user.id,
    canWrite: async (user, scope) => scope === user.id,
    rows: async (tx, scope, kind, ids) => {
      if (kind !== "note") return [];
      const rows = await tx
        .select()
        .from(notes)
        .where(and(eq(notes.userId, scope), inArray(notes.id, ids)));
      return rows.map((n) => ({
        id: n.id,
        data: { title: n.title, created_at: n.createdAt.toISOString() },
      }));
    },
    commands: {
      "notes.create": async (tx, args, { user }) => {
        const [row] = await tx
          .insert(notes)
          .values({ id: id(args), userId: user.id, title: String(args.title ?? "") })
          .returning();
        await recordChange(tx, { scope: user.id, kind: "note", id: row!.id });
      },
      "notes.delete": async (tx, args, { user }) => {
        const gone = await tx
          .delete(notes)
          .where(and(eq(notes.id, id(args)), eq(notes.userId, user.id)))
          .returning({ id: notes.id });
        if (gone.length === 0) throw new CommandError("not_found", "No such note.");
        await recordChange(tx, { scope: user.id, kind: "note", id: id(args), deleted: true });
      },
    },
  });
}

let routes: ReturnType<typeof createSync> | undefined;
export const sync = () => (routes ??= createSync());
