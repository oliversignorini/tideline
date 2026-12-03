// The demo app's API layer for notes, the shape sloop's `lib/<domain>/service.ts` takes: every
// read and write goes through these with a client already scoped to the caller. tideline's
// commands call them like any route would; nothing writes the table another way.
import type { SupabaseClient } from "@supabase/supabase-js";

const fail = (error: unknown) => {
  if (error) throw error;
};

export async function createNote(
  db: SupabaseClient,
  note: { id: string; scope: string; title: string },
) {
  fail((await db.from("notes").insert(note)).error);
}

/** False when the scope has no such note (or the caller can't see it). */
export async function renameNote(
  db: SupabaseClient,
  { id, scope, title }: { id: string; scope: string; title: string },
): Promise<boolean> {
  const { data, error } = await db
    .from("notes")
    .update({ title })
    .eq("id", id)
    .eq("scope", scope)
    .select("id");
  fail(error);
  return data!.length > 0;
}

export async function deleteNote(db: SupabaseClient, { id, scope }: { id: string; scope: string }) {
  fail((await db.from("notes").delete().eq("id", id).eq("scope", scope)).error);
}

export async function notesByIds(db: SupabaseClient, scope: string, ids: string[]) {
  const { data, error } = await db
    .from("notes")
    .select("id, title")
    .eq("scope", scope)
    .in("id", ids);
  fail(error);
  return data as { id: string; title: string }[];
}

/** The caller's membership of a scope: null, or whether they may write it. */
export async function membership(db: SupabaseClient, scope: string) {
  const { data, error } = await db
    .from("scope_members")
    .select("can_write")
    .eq("scope", scope)
    .maybeSingle();
  fail(error);
  return data as { can_write: boolean } | null;
}
