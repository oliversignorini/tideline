// `pnpm conformance <base-url>`: runs the conformance suite against a live adapter; exits 1 on any failure.
import { runConformance } from "../conformance.ts";

const [base] = process.argv.slice(2);
if (!base) {
  console.error("usage: pnpm conformance <base-url>");
  process.exit(2);
}
const env = process.env;
const skip =
  env.TIDELINE_SKIP_CHECKS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean) ?? [];
const results = await runConformance(base, {
  authA: env.TIDELINE_AUTH_A,
  authB: env.TIDELINE_AUTH_B,
  authReader: env.TIDELINE_AUTH_READER,
  authA2: env.TIDELINE_AUTH_A2,
  scopeA: env.TIDELINE_SCOPE_A,
  scopeB: env.TIDELINE_SCOPE_B,
  skip,
  severalRequests: env.TIDELINE_SEVERAL_REQUESTS === "1",
}).catch((e: Error) => {
  // The only throw: a skip name that isn't a check. Checks report their own failures.
  console.error(e.message);
  process.exit(2);
});
for (const r of results) console.log(r.ok ? `✓ ${r.name}` : `✗ ${r.name}: ${r.error}`);
for (const name of skip) console.log(`- ${name}: skipped (TIDELINE_SKIP_CHECKS)`);
const failed = results.filter((r) => !r.ok).length;
const skipped = skip.length ? `, ${skip.length} skipped` : "";
console.log(
  (failed ? `${failed} of ${results.length} failed` : `all ${results.length} passed`) + skipped,
);
// exitCode, not exit(): piped stdout must flush first.
process.exitCode = failed ? 1 : 0;
