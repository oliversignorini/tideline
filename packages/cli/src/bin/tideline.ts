#!/usr/bin/env node
// `tideline init [--stack django|drizzle] [--dry-run]`: scaffolds tideline's glue into the app in
// the working directory (src/init.ts).
import { parseArgs } from "node:util";
import { init, type Stack } from "../init.ts";

const USAGE = "Usage: tideline init [--stack django|drizzle] [--dry-run]";
const VERBS = {
  create: ["wrote", "would write"],
  append: ["added to", "would add to"],
  exists: ["left alone (already there)", "would leave alone (already there)"],
  present: ["left alone (already has tideline)", "would leave alone (already has tideline)"],
} as const;

try {
  const { values, positionals } = parseArgs({
    options: {
      stack: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
    allowPositionals: true,
  });
  if (values.help || positionals[0] !== "init" || positionals.length > 1) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 2);
  }
  if (values.stack !== undefined && values.stack !== "django" && values.stack !== "drizzle")
    throw new Error(`--stack must be django or drizzle, got ${values.stack}`);
  const dry = values["dry-run"] ?? false;
  const result = init(process.cwd(), { stack: values.stack as Stack | undefined, dryRun: dry });
  const { found } = result;
  console.log(
    found.stack === "django"
      ? `Found Django in ${found.api}` + (found.web ? `, and a Next app in ${found.web}.` : ".")
      : "Found Drizzle on Next.",
  );
  if (dry) console.log("Dry run: nothing is written.");
  for (const step of result.steps) console.log(`  ${VERBS[step.action][dry ? 1 : 0]} ${step.path}`);
  console.log("\nInstall the packages:");
  for (const cmd of result.install) console.log(`  ${cmd}`);
  console.log("\nThen:");
  result.next.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
