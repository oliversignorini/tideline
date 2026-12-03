// tideline's routes under /api/tideline: the base URL the client and `pnpm conformance` point at.
import { createDemo } from "../../../../src/demo.ts";

const demo = createDemo({
  url: process.env.SUPABASE_URL!,
  anonKey: process.env.SUPABASE_ANON_KEY!,
  serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY!,
});

export const GET = demo.GET;
export const POST = demo.POST;
