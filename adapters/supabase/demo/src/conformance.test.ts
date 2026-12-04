// The full conformance suite over HTTP against this Next demo (`next dev`, its real route file) on
// the local Supabase stack: PostgREST, Auth and Postgres with the demo's migrations. Skipped when
// that stack isn't running (`supabase start` in adapters/supabase/demo).
import { readFileSync } from "node:fs";

import { afterAll, expect, it } from "vitest";

import {
  COMPACTION_CHECKS,
  PARTIAL_CHECKS,
  VISIBILITY_CHECKS,
  runConformance,
} from "@tideline/protocol/conformance";

import { localSupabase, seed } from "./seed.ts";
import { serveNextDemo } from "./serve.ts";

const supabase = localSupabase();
let demo: Awaited<ReturnType<typeof serveNextDemo>> | undefined;
afterAll(() => demo?.close());

it("migrates with the adapter's own tideline.sql", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  expect(read("../supabase/migrations/20261204000000_tideline.sql")).toBe(
    read("../../src/tideline.sql"),
  );
});

it.skipIf(!supabase)("passes the full conformance suite", { timeout: 480_000 }, async () => {
  const users = await seed(supabase!);
  demo = await serveNextDemo(supabase!);
  // Per-row visibility (#48) is not in this adapter yet: #90 drops this skip.
  // Partial sync (#50) neither: #101 drops its skip. Nor the compacted log (#52): #126.
  const results = await runConformance(demo.url, {
    skip: [...VISIBILITY_CHECKS, ...PARTIAL_CHECKS, ...COMPACTION_CHECKS],
    authA: users.ann,
    authB: users.bob,
    authReader: users.cat,
    severalRequests: true,
  });
  expect(results.filter((r) => !r.ok)).toEqual([]);
  // Every check ran: the list in packages/protocol/src/conformance.test.ts.
  expect(results).toHaveLength(18);
});
