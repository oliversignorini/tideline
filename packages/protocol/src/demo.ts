// The notes demo the conformance suite needs (docs/protocol.md, "Conformance"), on the reference server.
import {
  CommandError,
  createReferenceServer,
  type CommandHandler,
  type ReferenceServerOptions,
} from "./server.ts";

/** Bearer token → scopes. ann reads and writes a, bob reads and writes b, cat only reads both. */
const READS: Record<string, string[]> = { ann: ["a"], bob: ["b"], cat: ["a", "b"] };
const WRITES: Record<string, string[]> = { ann: ["a"], bob: ["b"] };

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

const allows = (table: Record<string, string[]>) => (user: string, scope: string) =>
  Object.hasOwn(table, user) && table[user]!.includes(scope);

/** `overrides` lets a test break one hook. */
export const createDemoServer = (overrides: Partial<ReferenceServerOptions> = {}) =>
  createReferenceServer({
    authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
    canRead: allows(READS),
    canWrite: allows(WRITES),
    commands: notesCommands,
    ...overrides,
  });
