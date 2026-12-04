# Add tideline to a skiff app

A skiff app (Next.js, Drizzle, Postgres or Neon, Better Auth) gets the Drizzle adapter on the server and the React bindings in the browser. The first screen to convert is the notes list, `/notes`: the template's one resource, read by one user. Afterwards it reads from the browser's copy, adds a note at once, works offline, and shows a note added in another window within a second or two.

The words scope, command, applier and change log are in [the glossary](../../GLOSSARY.md); the decisions behind them in [decisions.md](../architecture/decisions.md). The keel version of this guide: [keel.md](keel.md).

```mermaid
flowchart LR
  P["/notes page"] -->|useCollection, useCommand| C[browser copy, IndexedDB]
  C -->|pull, push, stream| R["app/api/tideline/[...path]"]
  R --> S[lib/notes/sync.ts: the hooks]
  S --> V[lib/notes/service.ts]
  A["/api/v1/notes, Server Actions"] --> V
  V -->|recordChange, same transaction| DB[(Postgres)]
```

Every write to a synced table goes through the service layer, and the service records it in tideline's change log in the same transaction. That is what lets a write from the REST API or a Server Action reach a browser that synced through tideline.

## 1. Copy tideline in

tideline is not published. Its sources are copied into the app and committed there (how apps install it is still open, `decisions.md`). In a clean checkout of tideline on `beta`, after `pnpm install` there, run:

```sh
pnpm vendor <app>/vendor/tideline protocol client react drizzle
```

It writes `vendor/tideline/{protocol,client,react,drizzle}`, without tests, each with a `VENDORED.md` naming the commit (with `-dirty` when the checkout had local changes: don't ship that). Commit `vendor/` with the app. To upgrade, pull tideline and run the same command; it replaces each folder whole. Never edit the copy.

Then, in the app:

```sh
pnpm add ajv
```

and point the app at the copy:

- `tsconfig.json`, in `compilerOptions`: `"allowImportingTsExtensions": true`, and in `paths`: `"@tideline/*": ["./vendor/tideline/*"]`.
- `vitest.config.ts` and `vitest.db.config.ts`, in `resolve.alias`: `'@tideline': fileURLToPath(new URL('./vendor/tideline', import.meta.url)),`.
- `eslint.config.mjs`: add `'vendor/**'` to `globalIgnores`.
- `.prettierignore`: add `vendor/`.

Then `pnpm format`, so the edited files keep the repo's formatting.

## 2. Add tideline's tables

At the end of `lib/db/schema.ts`:

```ts
// ---- tideline's change log, counters and receipts (vendor/tideline, `pnpm vendor`)
export * from '../../vendor/tideline/drizzle/schema'
```

A relative path, not `@tideline/…`: drizzle-kit reads this file too. `pnpm db:generate` writes the migration (it reads `DATABASE_URL` from `.env.local`).

Notes written before tideline have no change-log entry, so no browser would ever pull them. Right after it, add one migration that logs them: `pnpm exec drizzle-kit generate --custom --name sync_existing_notes`, and fill the file it makes:

```sql
-- Puts every note written before tideline into its change log, so a client's
-- first pull sees it. Runs once, right after tideline's tables are created;
-- later writes log themselves (lib/notes/service.ts).
INSERT INTO "tideline_changes" ("scope", "seq", "kind", "object_id", "version")
SELECT "user_id", row_number() OVER (PARTITION BY "user_id" ORDER BY "created_at", "id"), 'note', "id", 1
FROM "notes";
--> statement-breakpoint
INSERT INTO "tideline_counters" ("scope", "last_seq")
SELECT "user_id", count(*) FROM "notes" GROUP BY "user_id";
```

`pnpm db:migrate` applies both. Commit them. Both must run in the same deploy, before the new code serves a write.

## 3. Record every write

In `lib/notes/service.ts`, each write runs in a transaction and calls `recordChange` last, with the note's scope (its user's id). `createNote` also takes the id the browser made up for the note (D11). Add the import with the others:

```ts
import { recordChange } from '@tideline/drizzle'
```

and change the three writes:

```diff
@@ export async function createNote(
   db: Db,
   userId: string,
   input: CreateNoteInput,
-  opts: { idempotencyKey?: string } = {}
+  opts: { idempotencyKey?: string; id?: string } = {}
 ): Promise<Note> {
   const key = opts.idempotencyKey
   try {
     if (!key) {
-      const [row] = await db
-        .insert(notes)
-        .values({ userId, title: input.title, body: input.body, status: input.status })
-        .returning()
-      return toApi(row)
+      return await db.transaction(async (tx) => {
+        const [row] = await tx
+          .insert(notes)
+          .values({
+            id: opts.id,
+            userId,
+            title: input.title,
+            body: input.body,
+            status: input.status,
+          })
+          .returning()
+        await recordChange(tx, { scope: userId, kind: 'note', id: row.id })
+        return toApi(row)
+      })
     }

     const requestHash = hashRequest(input)
@@ export async function createNote(

       const [row] = await tx
         .insert(notes)
-        .values({ userId, title: input.title, body: input.body, status: input.status })
+        .values({ id: opts.id, userId, title: input.title, body: input.body, status: input.status })
         .returning()
+      await recordChange(tx, { scope: userId, kind: 'note', id: row.id })
       const note = toApi(row)
       await tx
         .update(idempotencyKeys)
@@ export async function updateNote(
   patch: UpdateNoteInput
 ): Promise<Note> {
   try {
-    const [row] = await db
-      .update(notes)
-      .set({ ...patch, updatedAt: new Date() })
-      .where(and(eq(notes.id, id), eq(notes.userId, userId)))
-      .returning()
-    if (!row) throw ApiErrors.notFound('Note')
-    return toApi(row)
+    return await db.transaction(async (tx) => {
+      const [row] = await tx
+        .update(notes)
+        .set({ ...patch, updatedAt: new Date() })
+        .where(and(eq(notes.id, id), eq(notes.userId, userId)))
+        .returning()
+      if (!row) throw ApiErrors.notFound('Note')
+      await recordChange(tx, { scope: userId, kind: 'note', id })
+      return toApi(row)
+    })
   } catch (error) {
     if (error instanceof ApiError) throw error
     throw mapDbError(error as Error)
@@ export async function updateNote(
 }

 export async function deleteNote(db: Db, userId: string, id: string): Promise<void> {
-  const rows = await db
-    .delete(notes)
-    .where(and(eq(notes.id, id), eq(notes.userId, userId)))
-    .returning({ id: notes.id })
-  if (rows.length === 0) throw ApiErrors.notFound('Note')
+  await db.transaction(async (tx) => {
+    const rows = await tx
+      .delete(notes)
+      .where(and(eq(notes.id, id), eq(notes.userId, userId)))
+      .returning({ id: notes.id })
+    if (rows.length === 0) throw ApiErrors.notFound('Note')
+    await recordChange(tx, { scope: userId, kind: 'note', id, deleted: true })
+  })
 }
```

A service that writes without `recordChange` is a write no browser ever sees. `recordChange` locks the scope's counter until the transaction commits, so keep the transaction short.

## 4. Fill the hooks

`lib/notes/sync.ts` answers the adapter's five questions:

| Hook           | Question                          | Notes                                                                                              |
| -------------- | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `authenticate` | Who is calling?                   | The app's own `getAuthedUser`: the session cookie, or a personal access token. `null` answers 401. |
| `canRead`      | May they sync this scope?         | A scope here is one user's notes, named by the user's id.                                          |
| `canWrite`     | May they write to it?             | Asked once per push.                                                                               |
| `rows`         | What do these rows look like now? | The data the browser keeps. An id left out is a deleted row.                                       |
| `commands`     | What does each command do?        | Each validates its args and calls the service, with the command's transaction.                     |

```ts
import 'server-only'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { CommandError, createTideline, type Tx } from '@tideline/drizzle'
import { ApiError } from '@/lib/api/errors'
import { getAuthedUser, type AuthedUser } from '@/lib/auth/session'
import { getDb, type Db } from '@/lib/db'
import { notes } from '@/lib/db/schema'
import { createNoteSchema, updateNoteSchema } from '@/lib/notes/schemas'
import { createNote, deleteNote, updateNote } from '@/lib/notes/service'

/**
 * tideline's routes for notes (app/api/tideline/[...path]). Each user's notes
 * are one scope, named by the user's id: only that user reads or writes it.
 * Commands go through the same service functions as the API and the Server
 * Actions; each of those records its change, so every write reaches every
 * synced client.
 */

// The services take a Db; the command's transaction runs every query they use.
const asDb = (tx: Tx) => tx as unknown as Db

/** A refused service call (a 4xx), as the command's receipt. Anything else
 * throws on, so the push fails and the browser sends the command again. */
async function refuse<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ApiError && error.status === 404)
      throw new CommandError('not_found', 'No such note.')
    if (error instanceof ApiError && error.status >= 400 && error.status < 500)
      throw new CommandError('invalid_args', error.message)
    throw error
  }
}

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args)
  if (!parsed.success)
    throw new CommandError('invalid_args', parsed.error.issues[0]?.message ?? 'Invalid note.')
  return parsed.data
}

const withId = z.object({ id: z.uuid() })

/** The routes on `db`; tests pass their own database and sign-in. */
export function createNotesSync(
  db: Db,
  authenticate = (req: Request) => getAuthedUser(req).catch(() => null)
) {
  return createTideline<AuthedUser>({
    db,
    authenticate,
    canRead: (user, scope) => scope === user.id,
    canWrite: (user, scope) => scope === user.id,
    rows: async (tx, scope, kind, ids) => {
      if (kind !== 'note') return []
      const rows = await tx
        .select()
        .from(notes)
        .where(and(eq(notes.userId, scope), inArray(notes.id, ids)))
      return rows.map((n) => ({
        id: n.id,
        data: {
          title: n.title,
          body: n.body,
          status: n.status,
          created_at: n.createdAt.toISOString(),
        },
      }))
    },
    commands: {
      'notes.create': async (tx, args, { user }) => {
        const { id } = parse(withId, args)
        const input = parse(createNoteSchema, args)
        await refuse(() => createNote(asDb(tx), user.id, input, { id }))
      },
      'notes.update': async (tx, args, { user }) => {
        const { id } = parse(withId, args)
        const patch = parse(updateNoteSchema, args)
        await refuse(() => updateNote(asDb(tx), user.id, id, patch))
      },
      'notes.delete': async (tx, args, { user }) => {
        const { id } = parse(withId, args)
        await refuse(() => deleteNote(asDb(tx), user.id, id))
      },
    },
  })
}

// Built on first request, so importing this module (next build) needs no database.
let routes: ReturnType<typeof createNotesSync> | undefined
export const notesSync = () => (routes ??= createNotesSync(getDb()))
```

And the route, `app/api/tideline/[...path]/route.ts`:

```ts
import { notesSync } from '@/lib/notes/sync'

// tideline's pull, push and stream: the base URL the browser's client opens on.
export const dynamic = 'force-dynamic'
export const GET = (req: Request) => notesSync().GET(req)
export const POST = (req: Request) => notesSync().POST(req)
```

`proxy.ts` needs no change: the route checks the session itself.

## 5. Test it

`test/db/sync.test.ts`, run by `pnpm test:db`:

```ts
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import type { AuthedUser } from '@/lib/auth/session'
import { createNote } from '@/lib/notes/service'
import { createNotesSync } from '@/lib/notes/sync'
import { closeTestDb, makeUser, testDb } from './helpers'

afterAll(closeTestDb)

/** The sync routes, signed in as whoever the request's `x-user` names. */
async function setup() {
  const db = testDb()
  const a = await makeUser(db, 'a')
  const b = await makeUser(db, 'b')
  const users: Record<string, AuthedUser> = { [a.id]: a, [b.id]: b }
  const sync = createNotesSync(db, async (req) => users[req.headers.get('x-user') ?? ''] ?? null)
  const call = (as: string, path: string, body?: unknown) =>
    (body ? sync.POST : sync.GET)(
      new Request(`http://app.test/api/tideline${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-user': as, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
    )
  const push = async (as: string, scope: string, name: string, args: object) => {
    const res = await call(as, '/push', { scope, commands: [{ id: randomUUID(), name, args }] })
    const body = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(200)
    return body.results[0]
  }
  const pull = async (as: string, scope: string) => (await call(as, `/pull?scope=${scope}`)).json()
  return { db, a, b, call, push, pull }
}

describe('notes sync', () => {
  it('a note created by a command comes back on pull', async () => {
    const { a, push, pull } = await setup()
    const id = randomUUID()
    // The browser's created_at only orders the pending row; the server keeps its own.
    const created_at = '2000-01-01T00:00:00.000Z'
    expect(
      await push(a.id, a.id, 'notes.create', { id, title: 'Synced', body: '', created_at })
    ).toMatchObject({ status: 'accepted' })
    const { rows } = await pull(a.id, a.id)
    expect(rows).toContainEqual(
      expect.objectContaining({
        kind: 'note',
        id,
        data: expect.objectContaining({ title: 'Synced' }),
      })
    )
    expect(rows.find((r: { id: string }) => r.id === id).data.created_at).not.toBe(created_at)
  })

  it('a note written outside sync (API, Server Action) syncs too, and so does its delete', async () => {
    const { db, a, push, pull } = await setup()
    const note = await createNote(db, a.id, { title: 'From the API', body: '', status: 'draft' })
    expect((await pull(a.id, a.id)).rows.map((r: { id: string }) => r.id)).toContain(note.id)
    expect(await push(a.id, a.id, 'notes.delete', { id: note.id })).toMatchObject({
      status: 'accepted',
    })
    expect((await pull(a.id, a.id)).deleted).toContainEqual(
      expect.objectContaining({ id: note.id })
    )
  })

  it("one user can neither read nor write another's notes", async () => {
    const { a, b, call } = await setup()
    expect((await call(b.id, `/pull?scope=${a.id}`)).status).toBe(403)
    const write = { scope: a.id, commands: [{ id: randomUUID(), name: 'notes.delete', args: {} }] }
    expect((await call(b.id, '/push', write)).status).toBe(403)
  })
})
```

## 6. Convert the notes list

The page becomes a shell that hands the user's id to a client component; the list and the form read and write the browser's copy. The detail page, `/notes/[id]`, stays as it is: its Server Action goes through `updateNote`, so a status change shows in the list live.

New: `app/(app)/notes/tideline.ts`, the browser's half of the contract. Its row shape matches `rows` in `sync.ts`; each applier shows a command's result before the server answers:

```ts
import { collection, type ApplierTx } from '@tideline/client'
import { createTideline } from '@tideline/react'
import type { NoteStatus } from '@/lib/notes/schemas'

/** A note as the browser holds it: lib/notes/sync.ts's `rows` sends this shape. */
type SyncedNote = { title: string; body: string; status: NoteStatus; created_at: string }

export const collections = { note: collection<SyncedNote>() }
type Tx = ApplierTx<typeof collections>

/** Each command's instant local result; the server's answer replaces it (lib/notes/sync.ts). */
export const appliers = {
  // Pure: the caller stamps created_at when it makes the command.
  'notes.create': (
    tx: Tx,
    args: { id: string; title: string; body: string; created_at: string },
  ) =>
    tx.put('note', args.id, {
      title: args.title,
      body: args.body,
      status: 'draft',
      created_at: args.created_at,
    }),
  'notes.update': (tx: Tx, { id, ...patch }: { id: string } & Partial<SyncedNote>) => {
    const note = tx.get('note', id)
    if (!note) throw new Error('No such note.')
    tx.put('note', id, { ...note.data, ...patch })
  },
  'notes.delete': (tx: Tx, args: { id: string }) => tx.delete('note', args.id),
}

/** Bump it when SyncedNote changes shape: every browser drops its copy and pulls again. */
export const SCHEMA_HASH = '1'

export const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
})
```

New: `app/(app)/notes/synced-notes.tsx` opens the copy and renders the list:

```tsx
'use client'

import { openClient, type Client } from '@tideline/client'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { NoteForm } from '@/app/(app)/notes/note-form'
import {
  appliers,
  collections,
  Provider,
  SCHEMA_HASH,
  useCollection,
  useSyncStatus,
} from '@/app/(app)/notes/tideline'

/** Opens this user's local copy of their notes and keeps it synced. */
export function SyncedNotes({ userId }: { userId: string }) {
  const [client, setClient] = useState<Client>()
  const [failed, setFailed] = useState<string>()
  useEffect(() => {
    let opened: Client | undefined
    let gone = false
    void openClient({
      // One local database per user, so a shared browser never shows one user another's notes.
      name: `notes-${userId}`,
      schemaHash: SCHEMA_HASH,
      url: '/api/tideline',
      scopes: [userId],
      collections,
      appliers,
    }).then(
      (c) => {
        if (gone) c.close()
        else setClient((opened = c))
      },
      // No IndexedDB (a private window in some browsers), or no Web Locks
      // (a page that isn't a secure context: https, or localhost).
      (error: unknown) => setFailed(error instanceof Error ? error.message : String(error))
    )
    return () => {
      gone = true
      opened?.close()
    }
  }, [userId])

  if (failed)
    return (
      <p role="alert" className="text-sm text-destructive">
        The offline copy did not open: {failed}
      </p>
    )
  if (!client) return <p className="text-sm text-muted-foreground">Loading notes…</p>
  return (
    <Provider client={client}>
      <NoteForm scope={userId} />
      <NotesList />
    </Provider>
  )
}

function NotesList() {
  const { loaded, rows: notes } = useCollection('note')
  const status = useSyncStatus()
  const sorted = [...notes].sort((a, b) => b.data.created_at.localeCompare(a.data.created_at))
  return (
    <>
      <p className="text-sm text-muted-foreground" role="status">
        {status.online ? 'Online' : 'Offline'}
        {status.pending ? ` · ${status.pending} waiting to sync` : ''}
      </p>
      <div className="flex flex-col gap-3" data-testid="notes-list">
        {!loaded ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : sorted.length === 0 ? (
          <p className="text-sm text-muted-foreground">No notes yet.</p>
        ) : (
          sorted.map((note) => {
            const card = (
              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle>{note.data.title}</CardTitle>
                    <Badge variant="secondary">
                      {note.version === 0 ? 'saving' : note.data.status}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent>
                  <p className="line-clamp-2 text-sm text-muted-foreground">{note.data.body}</p>
                </CardContent>
              </Card>
            )
            // Version 0: shown here but not on the server yet, so its page would 404
            // (and Next would cache that). It becomes a link once the server has it.
            return note.version === 0 ? (
              <div key={note.id} data-testid="note-item">
                {card}
              </div>
            ) : (
              <Link key={note.id} href={`/notes/${note.id}`} data-testid="note-item">
                {card}
              </Link>
            )
          })
        )}
      </div>
    </>
  )
}
```

Replace `app/(app)/notes/note-form.tsx`: it sends `notes.create` instead of calling a Server Action.

```tsx
'use client'

import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCommand } from '@/app/(app)/notes/tideline'
import { createNoteSchema } from '@/lib/notes/schemas'

export function NoteForm({ scope }: { scope: string }) {
  const create = useCommand('notes.create')
  const [error, setError] = useState<string>()

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const parsed = createNoteSchema.safeParse({
      title: data.get('title'),
      body: data.get('body') ?? '',
    })
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Invalid note.')
    setError(undefined)
    form.reset()
    // Shows at once and syncs in the background; a failure here means it was never queued.
    create(scope, {
      id: crypto.randomUUID(),
      title: parsed.data.title,
      body: parsed.data.body,
      created_at: new Date().toISOString(),
    }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-col gap-2">
        <Label htmlFor="title">Title</Label>
        <Input id="title" name="title" required maxLength={200} />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="body">Body</Label>
        <Input id="body" name="body" />
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit">Add note</Button>
    </form>
  )
}
```

Replace `app/(app)/notes/page.tsx`; its paging and `searchParams` go:

```tsx
import { getAuthedServerUser } from '@/lib/auth/session'
import { SyncedNotes } from '@/app/(app)/notes/synced-notes'

export default async function NotesPage() {
  const user = await getAuthedServerUser()
  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-6">
      <h1 className="text-2xl font-semibold">Notes</h1>
      <SyncedNotes userId={user.id} />
    </div>
  )
}
```

A note the browser made is on the list before the server has it, and its page would 404 until then (Next would cache that 404). So a card with version 0 shows "saving" and is not a link yet. The template's e2e spec clicks a new note at once; in `e2e/skeleton.spec.ts`, make it wait for the link:

```diff
@@ test('@baseline sign up, sign in, create a note, sign out', async ({ page }) =>
   await page.getByRole('button', { name: 'Add note' }).click()
   await expect(page.getByText(title)).toBeVisible()

-  // The note has a detail page, and its status can change from the UI.
-  await page.getByText(title).click()
+  // The note has a detail page once the server has it, and its status can change from the UI.
+  await page.getByRole('link', { name: title }).click()
   await expect(page.getByTestId('note-title')).toHaveText(title)
   await page.getByRole('button', { name: 'Mark published' }).click()
   await expect(page.getByRole('button', { name: 'Mark draft' })).toBeVisible()
```

In `app/(app)/notes/actions.ts`, delete `createNoteAction` and `CreateNoteState`, and the imports only they used. The list no longer pages: a scope syncs whole (D16).

```diff
-import { createNoteSchema, noteStatusSchema } from '@/lib/notes/schemas'
-import { createNote, updateNote } from '@/lib/notes/service'
+import { noteStatusSchema } from '@/lib/notes/schemas'
+import { updateNote } from '@/lib/notes/service'
```

The browser's copy needs IndexedDB and Web Locks, so the page must be a secure context: `https`, or `localhost` in development. Anywhere else the copy does not open and the page says why.

## 7. Check it

- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:db`, `pnpm build` and `pnpm test:e2e` pass. The e2e specs drive this page through the same labels and test ids; start the app first (`playwright.config.ts` starts none).
- `pnpm dev`, sign up, open `/notes` in two browser windows (or a normal and a private one, signed in as the same user). A note added in one shows in the other within a couple of seconds, with no reload.
- With the network off (DevTools, Offline), add a note: it shows at once and the status line says it is waiting. Back online, it reaches the other window.

## The next resource

Each further resource repeats steps 2 (its backfill), 3, 4 and 6: `recordChange` in its services, a `rows` branch and its commands in `sync.ts`, and a collection with its appliers in the browser. Bump `SCHEMA_HASH` whenever a synced row's shape changes. One app has one route: when a second resource syncs, both share one `createTideline` (their `rows` switch on `kind`, their commands sit in one registry).
