// `pnpm conformance <base-url>`: runs the conformance suite against a live adapter; exits 1 on any failure.
import { runConformance } from "../conformance.ts";

const [base] = process.argv.slice(2);
if (!base) {
  console.error("usage: pnpm conformance <base-url>");
  process.exit(2);
}
const env = process.env;
const results = await runConformance(base, {
  authA: env.TIDELINE_AUTH_A,
  authB: env.TIDELINE_AUTH_B,
  authReader: env.TIDELINE_AUTH_READER,
  scopeA: env.TIDELINE_SCOPE_A,
  scopeB: env.TIDELINE_SCOPE_B,
});
for (const r of results) console.log(r.ok ? `✓ ${r.name}` : `✗ ${r.name}: ${r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} of ${results.length} failed` : `all ${results.length} passed`);
// exitCode, not exit(): piped stdout must flush first.
process.exitCode = failed ? 1 : 0;
