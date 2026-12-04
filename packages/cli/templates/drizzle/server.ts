import "server-only";
import { CommandError, createTideline } from "@tideline/drizzle";
import { getDb } from "@/lib/db";

/**
 * tideline's server hooks, written by `tideline init` (app/api/tideline/[...path]/route.ts serves
 * them). This file is yours: fill the three hooks, then add each synced kind to `rows` and each
 * command to `commands`. Until a hook is filled it refuses, so nothing syncs by accident.
 */

/** Whoever `authenticate` returns. TODO: your app's signed-in user type. */
export type User = { id: string };

export function createSync(db = getDb()) {
  return createTideline<User>({
    db,
    // Who is calling? Null answers 401.
    authenticate: async (/* req */) => {
      // TODO: your app's own sign-in (the session cookie, a token).
      return null;
    },
    // May this user sync this scope (an org, a project, their own data, named by its id)?
    canRead: async (/* user, scope */) => {
      // TODO: ask your app's own permissions.
      return false;
    },
    // May they write to it? Asked once per push; each command still decides per row.
    canWrite: async (/* user, scope */) => {
      // TODO: ask your app's own permissions.
      return false;
    },
    // The rows of one kind in a scope, as the browser keeps them. An id left out is a deleted row.
    // TODO: one branch per synced kind (lib/tideline/client.tsx names its collections).
    rows: async (/* tx, scope, kind, ids */) => [],
    // One handler per command the browser sends. Each calls your service with this `tx`, and the
    // service calls `recordChange(tx, { scope, kind, id })` for every write it makes.
    commands: {
      // TODO: the example command in lib/tideline/client.tsx. Refuses until written.
      "items.create": async () => {
        throw new CommandError("not_implemented", "Write items.create in lib/tideline/server.ts.");
      },
    },
  });
}

// Built on first request, so importing this module (next build) needs no database.
let routes: ReturnType<typeof createSync> | undefined;
export const sync = () => (routes ??= createSync());
