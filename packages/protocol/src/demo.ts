// The notes demo the conformance suite needs (docs/protocol.md, "Conformance"), on the reference server.
import { CommandError, createReferenceServer, type CommandHandler } from "./server.ts";

/** Bearer token → the scopes that user may read and write. ann has a, bob has b. */
const READS: Record<string, string[]> = { ann: ["a"], bob: ["b"] };

const id = (args: Record<string, unknown>) => {
  if (typeof args.id !== "string") throw new CommandError("invalid_args", "Needs an id.");
  return args.id;
};
const title = (args: Record<string, unknown>) => {
  if (typeof args.title !== "string") throw new CommandError("invalid_args", "Needs a title.");
  return args.title;
};

export const notesCommands: Record<string, CommandHandler> = {
  "notes.create": (tx, args) => {
    tx.put("note", id(args), { title: title(args) });
    return { id: args.id as string };
  },
  "notes.rename": (tx, args) => {
    const t = title(args);
    const note = tx.get("note", id(args));
    if (!note) throw new CommandError("not_found", "No such note.");
    tx.put("note", args.id as string, { ...note.data, title: t });
  },
  "notes.delete": (tx, args) => tx.delete("note", id(args)),
};

const canAccess = (user: string, scope: string) =>
  Object.hasOwn(READS, user) && READS[user]!.includes(scope);

export const createDemoServer = () =>
  createReferenceServer({
    authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
    canRead: canAccess,
    canWrite: canAccess,
    commands: notesCommands,
  });
