// The full conformance suite over HTTP against this Next demo (`next dev`, its real
// route file and node-postgres), on Postgres: PGlite served on the Postgres wire protocol.
import { afterAll, expect, it } from "vitest";

import {
  COMPACTION_CHECKS,
  PARTIAL_CHECKS,
  VISIBILITY_CHECKS,
  runConformance,
} from "@tideline/protocol/conformance";

import { serveNextDemo } from "./serve.ts";

let demo: Awaited<ReturnType<typeof serveNextDemo>> | undefined;
afterAll(() => demo?.close());

it("passes the full conformance suite", { timeout: 240_000 }, async () => {
  demo = await serveNextDemo();
  // Per-row visibility (#48) is not in this adapter yet: #89 drops this skip.
  // Partial sync (#50) neither: #100 drops its skip. Nor the compacted log (#52): #125.
  const results = await runConformance(demo.url, {
    skip: [...VISIBILITY_CHECKS, ...PARTIAL_CHECKS, ...COMPACTION_CHECKS],
  });
  expect(results.filter((r) => !r.ok)).toEqual([]);
  // Every check ran: the list in packages/protocol/src/conformance.test.ts.
  expect(results).toHaveLength(14);
});
