// The demo's local Supabase (`supabase start` in adapters/supabase/demo) and its three conformance
// users. `pnpm --filter @tideline/supabase-demo seed` prints the env lines for `next dev` and
// `pnpm conformance`; the access tokens last an hour.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createClient } from "@supabase/supabase-js";

import type { DemoEnv } from "./demo.ts";

const demoDir = fileURLToPath(new URL("..", import.meta.url));
const PASSWORD = "tideline-demo-password";

/** The running local stack's URL and keys, or null when the CLI or the stack isn't there. */
export function localSupabase(): DemoEnv | null {
  const status = spawnSync("supabase", ["status", "-o", "json", "--workdir", demoDir], {
    encoding: "utf8",
  });
  if (status.status !== 0) return null;
  try {
    // The CLI may print notices around the JSON.
    const env = JSON.parse(
      status.stdout.slice(status.stdout.indexOf("{"), status.stdout.lastIndexOf("}") + 1),
    ) as Record<string, string>;
    if (!env.API_URL || !env.ANON_KEY || !env.SERVICE_ROLE_KEY) return null;
    return { url: env.API_URL, anonKey: env.ANON_KEY, serviceRoleKey: env.SERVICE_ROLE_KEY };
  } catch {
    return null;
  }
}

/** ann reads and writes a, bob reads and writes b, cat only reads both (docs/protocol.md, "Conformance"). */
const MEMBERS: Record<string, { scope: string; can_write: boolean }[]> = {
  ann: [{ scope: "a", can_write: true }],
  bob: [{ scope: "b", can_write: true }],
  cat: [
    { scope: "a", can_write: false },
    { scope: "b", can_write: false },
  ],
};

/** Makes the three users and their memberships if missing; answers each one's `authorization` header. */
export async function seed({ url, anonKey, serviceRoleKey }: DemoEnv) {
  const auth = { persistSession: false, autoRefreshToken: false };
  const admin = createClient(url, serviceRoleKey, { auth });
  const headers: Record<string, string> = {};
  for (const [name, memberships] of Object.entries(MEMBERS)) {
    const email = `${name}@demo.test`;
    const made = await admin.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
    });
    if (made.error && made.error.code !== "email_exists") throw made.error;
    const user = createClient(url, anonKey, { auth });
    const { data, error } = await user.auth.signInWithPassword({ email, password: PASSWORD });
    if (error) throw error;
    const rows = memberships.map((m) => ({ ...m, user_id: data.user.id }));
    const upserted = await admin.from("scope_members").upsert(rows);
    if (upserted.error) throw upserted.error;
    headers[name] = `Bearer ${data.session.access_token}`;
  }
  return headers as { ann: string; bob: string; cat: string };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = localSupabase();
  if (!env) {
    console.error("no local Supabase: run `supabase start` in adapters/supabase/demo");
    process.exit(1);
  }
  const users = await seed(env);
  console.log(`SUPABASE_URL=${env.url}
SUPABASE_ANON_KEY=${env.anonKey}
SUPABASE_SERVICE_ROLE_KEY=${env.serviceRoleKey}
TIDELINE_AUTH_A="${users.ann}"
TIDELINE_AUTH_B="${users.bob}"
TIDELINE_AUTH_READER="${users.cat}"`);
}
