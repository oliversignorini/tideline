// The notes demo the conformance suite needs (docs/protocol.md, "Conformance"), on the reference server.
import {
  CommandError,
  createReferenceServer,
  type CommandHandler,
  type ReferenceServerOptions,
} from "./server.ts";

/** Bearer token → scopes. ann and dan read and write a, bob reads and writes b, cat only reads both. */
const READS: Record<string, string[]> = { ann: ["a"], dan: ["a"], bob: ["b"], cat: ["a", "b"] };
const WRITES: Record<string, string[]> = { ann: ["a"], dan: ["a"], bob: ["b"] };

/** A private note (`private_to`) is seen only by the user who made it private; the rest by every reader. */
const canSee: ReferenceServerOptions["canSee"] = (user, _scope, row) =>
  typeof row.data.private_to !== "string" || row.data.private_to === user;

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
    // Making a visible note private is notes.hide's, with its visibility entries.
    if (args.private === true && tx.get("note", id(args)))
      throw new CommandError("already_exists", "Hide the note instead.");
    tx.put("note", id(args), {
      title: title(args),
      ...(args.private === true && { private_to: tx.user }),
      ...(args.done === true && { done: true }),
    });
    return { id: args.id as string };
  },
  "notes.set_done": (tx, args) => {
    if (typeof args.done !== "boolean") throw new CommandError("invalid_args", "Needs done.");
    const note = tx.get("note", id(args));
    if (!note) throw new CommandError("not_found", "No such note.");
    tx.put("note", args.id as string, { ...note.data, done: args.done });
  },
  "notes.hide": (tx, args) => {
    const note = tx.get("note", id(args));
    if (!note) throw new CommandError("not_found", "No such note.");
    if (note.data.private_to) return;
    tx.put("note", args.id as string, { ...note.data, private_to: tx.user });
    // Everyone else who read the scope saw it until now.
    for (const [user, scopes] of Object.entries(READS))
      if (user !== tx.user && scopes.includes(tx.scope))
        tx.visibilityChanged(user, "note", args.id as string);
  },
  "notes.show": (tx, args) => {
    const note = tx.get("note", id(args));
    if (!note) throw new CommandError("not_found", "No such note.");
    const data = { ...note.data };
    delete data.private_to;
    // A row that becomes visible reaches every caller with its write: no visibility entry needed.
    tx.put("note", args.id as string, data);
  },
  "notes.rename": (tx, args) => {
    const t = title(args);
    const note = tx.get("note", id(args));
    if (!note) throw new CommandError("not_found", "No such note.");
    tx.put("note", args.id as string, { ...note.data, title: t });
  },
  "notes.delete": (tx, args) => tx.delete("note", id(args)),
  // Renames two notes, one write each; `stop` rejects after the first (conformance: several requests).
  "notes.rename_pair": (tx, args) => {
    const t = title(args);
    const ids = args.ids;
    if (!Array.isArray(ids) || ids.length !== 2)
      throw new CommandError("invalid_args", "Needs two ids.");
    for (const [i, noteId] of ids.entries()) {
      if (i === 1 && args.stop === true) throw new CommandError("stopped", "Stopped after one.");
      const note = tx.get("note", String(noteId));
      if (!note) throw new CommandError("not_found", "No such note.");
      tx.put("note", String(noteId), { ...note.data, title: t });
    }
  },
};

const allows = (table: Record<string, string[]>) => (user: string, scope: string) =>
  Object.hasOwn(table, user) && table[user]!.includes(scope);

/** `overrides` lets a test break one hook. */
export const createDemoServer = (overrides: Partial<ReferenceServerOptions> = {}) => {
  const options: ReferenceServerOptions = {
    authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
    canRead: allows(READS),
    canWrite: allows(WRITES),
    canSee,
    // The one window the partial checks need: notes not done.
    windows: { note: { open: (_user, row) => row.data.done !== true } },
    commands: notesCommands,
    ...overrides,
  };
  const server = createReferenceServer({
    ...options,
    commands: {
      ...options.commands,
      // Stands in for the host's tombstone retention job, run now (conformance: tombstone horizon).
      // shortcut: reads `server` after it is assigned and prunes outside the command's rollback; test seam only, a real host schedules the prune as a job.
      "notes.prune_tombstones": (tx) => server.pruneTombstones(tx.scope),
    },
  });
  return server;
};
