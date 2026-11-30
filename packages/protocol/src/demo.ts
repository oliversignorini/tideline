// The notes demo the conformance suite needs (docs/protocol.md, "Conformance"), on the reference server.
import { CommandError, createReferenceServer, type CommandHandler } from "./server.ts";

/** Bearer token → the scopes that user may read. ann reads a, bob reads b. */
const READS: Record<string, string[]> = { ann: ["a"], bob: ["b"] };

const title = (args: Record<string, unknown>) => {
  if (typeof args.id !== "string" || typeof args.title !== "string")
    throw new CommandError("invalid_args", "Needs an id and a title.");
  return args.title;
};

export const notesCommands: Record<string, CommandHandler> = {
  "notes.create": (tx, args) => {
    tx.put("note", args.id as string, { title: title(args) });
    return { id: args.id as string };
  },
  "notes.rename": (tx, args) => {
    const t = title(args);
    const note = tx.get("note", args.id as string);
    if (!note) throw new CommandError("not_found", "No such note.");
    tx.put("note", args.id as string, { ...note.data, title: t });
  },
  "notes.delete": (tx, args) => tx.delete("note", args.id as string),
};

export const createDemoServer = () =>
  createReferenceServer({
    authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
    canRead: (user, scope) => READS[user]?.includes(scope) ?? false,
    commands: notesCommands,
  });
