// The notes demo the conformance suite needs (docs/protocol.md, "Conformance"), on the Supabase adapter.
import { createClient } from "@supabase/supabase-js";

import { CommandError, createTideline } from "@tideline/supabase";

import { createNote, deleteNote, membership, notesByIds, renameNote } from "./notes.ts";

export interface DemoEnv {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
}

/** A signed-in caller: their id, and the access token their own client sends. */
interface User {
  id: string;
  jwt: string;
}

const noSession = { persistSession: false, autoRefreshToken: false };

const text = (args: Record<string, unknown>, key: string) => {
  if (typeof args[key] !== "string") throw new CommandError("invalid_args", `Needs ${key}.`);
  return args[key];
};

export function createDemo({ url, anonKey, serviceRoleKey }: DemoEnv) {
  const admin = createClient(url, serviceRoleKey, { auth: noSession });
  const client = (user: User, headers: Record<string, string>) =>
    createClient(url, anonKey, {
      auth: noSession,
      global: { headers: { ...headers, authorization: `Bearer ${user.jwt}` } },
    });
  return createTideline<User>({
    admin,
    client,
    authenticate: async (req) => {
      const jwt = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!jwt) return null;
      const { data } = await admin.auth.getUser(jwt);
      return data.user && { id: data.user.id, jwt };
    },
    canRead: async (user, scope) => !!(await membership(client(user, {}), scope)),
    canWrite: async (user, scope) => !!(await membership(client(user, {}), scope))?.can_write,
    rows: async (db, scope, kind, ids) =>
      kind !== "note"
        ? []
        : (await notesByIds(db, scope, ids)).map(({ id, title }) => ({ id, data: { title } })),
    commands: {
      "notes.create": async (db, args, { scope }) => {
        const id = text(args, "id");
        await createNote(db, { id, scope, title: text(args, "title") });
        return { id };
      },
      "notes.rename": async (db, args, { scope }) => {
        const renamed = await renameNote(db, {
          id: text(args, "id"),
          scope,
          title: text(args, "title"),
        });
        if (!renamed) throw new CommandError("not_found", "No such note.");
      },
      "notes.delete": async (db, args, { scope }) => {
        await deleteNote(db, { id: text(args, "id"), scope });
      },
      // Two requests, so the conformance checks for commands over several requests reach the adapter.
      "notes.rename_pair": async (db, args, { scope }) => {
        const ids = args.ids;
        if (!Array.isArray(ids) || ids.length !== 2)
          throw new CommandError("invalid_args", "Needs two ids.");
        const title = text(args, "title");
        for (const [i, id] of ids.entries()) {
          if (i === 1 && args.stop === true)
            throw new CommandError("stopped", "Stopped after one.");
          if (!(await renameNote(db, { id: String(id), scope, title })))
            throw new CommandError("not_found", "No such note.");
        }
      },
    },
  });
}
