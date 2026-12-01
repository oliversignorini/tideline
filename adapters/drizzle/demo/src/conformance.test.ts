// The pull half of the conformance suite against this Next demo's route handlers, on Postgres (PGlite).
import { PGlite } from "@electric-sql/pglite";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/pglite";
import { expect, it } from "vitest";

import { runConformance } from "@tideline/protocol/conformance";

import { createDemo } from "./demo.ts";
import * as schema from "./schema.ts";

/** Pull's checks. The rest need the adapter's push and stream (#22). */
const PULL_HALF = ["ordering", "since", "tombstones", "epoch reset", "limit cap"];

it("passes the pull half of the conformance suite", { timeout: 120_000 }, async () => {
  const db = drizzle(new PGlite(), { schema });
  for (const s of await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema)))
    await db.execute(s);
  const demo = createDemo(db);
  const results = await runConformance("http://demo/api/tideline", {
    fetch: async (input, init) => {
      const req = new Request(input, init);
      return req.method === "POST" ? demo.POST(req) : demo.GET(req);
    },
  });
  const pull = results.filter((r) => PULL_HALF.includes(r.name));
  expect(pull.filter((r) => !r.ok)).toEqual([]);
  expect(pull.map((r) => r.name)).toEqual(PULL_HALF);
});
