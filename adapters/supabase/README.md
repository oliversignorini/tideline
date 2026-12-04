# @tideline/supabase

Server adapter for [tideline](https://github.com/oliversignorini/tideline), local-first sync for the stack you already have, on Supabase. It serves the protocol's three routes (pull, push, stream) as web `Request` handlers, so it drops into a Next.js route. A database trigger writes the change log, so a row and its log entry commit together whoever writes it: a command, your own services, or someone in Studio.

```sh
pnpm add @tideline/supabase @supabase/supabase-js
```

**Tables and functions.** Copy the package's SQL into your migrations, then attach the trigger to each synced table. A synced table has a uuid `id` and a text column naming its scope:

```sh
cp node_modules/@tideline/supabase/dist/tideline.sql supabase/migrations/<timestamp>_tideline.sql
```

```sql
create trigger tideline after insert or update or delete on public.notes
  for each row execute function public.tideline_track('note', 'scope');
```

**Hooks.** Your sign-in, your permissions, your rows and your commands. `admin` is a service-role client; `client` makes one that acts as the caller, so your row-level security still applies:

```ts
import { CommandError, createTideline } from "@tideline/supabase";

export const sync = createTideline<User>({
  admin,
  client: (user, headers) => callerClient(user, headers),
  authenticate: async (req) => currentUser(req), // null answers 401
  canRead: async (user, scope) => isMember(user, scope),
  canWrite: async (user, scope) => isMember(user, scope),
  rows: async (db, scope, kind, ids) => noteRows(db, scope, ids),
  commands: {
    "notes.create": async (db, args, { scope }) => createNote(db, scope, args),
  },
});
```

**Routes.**

```ts
// app/api/tideline/[...path]/route.ts
export const dynamic = "force-dynamic";
export const GET = (req: Request) => sync.GET(req);
export const POST = (req: Request) => sync.POST(req);
```

A full worked example, with policies and three users, is the [notes demo](https://github.com/oliversignorini/tideline/tree/main/adapters/supabase/demo).

The adapter never decides who may see or change a row: it asks your hooks.

Docs: [the repo's README](https://github.com/oliversignorini/tideline#readme) · [protocol](https://github.com/oliversignorini/tideline/blob/main/docs/protocol.md)

MIT
