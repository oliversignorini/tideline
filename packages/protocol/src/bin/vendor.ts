// `pnpm vendor <dest> <package...>`: copies tideline's sources into an app (docs/install/).
// TypeScript packages land in `<dest>/<package>`, the Django adapter in `<dest>/tideline_django`.
import { execSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../../../..");
const SOURCES: Record<string, [from: string, to: string]> = {
  protocol: ["packages/protocol/src", "protocol"],
  client: ["packages/client/src", "client"],
  react: ["packages/react/src", "react"],
  drizzle: ["adapters/drizzle/src", "drizzle"],
  django: ["adapters/django/src/tideline_django", "tideline_django"],
};
const SKIP = new Set(["bin", "tab-fixture", "__pycache__"]);
const MARKER = "VENDORED.md";

/** Replaces `<root>/<package's folder>` with that package's sources at commit `sha`. */
export function vendor(root: string, pkg: string, sha: string): void {
  const source = Object.hasOwn(SOURCES, pkg) ? SOURCES[pkg] : undefined;
  if (!source) throw new Error(`unknown package ${pkg}: one of ${Object.keys(SOURCES).join(", ")}`);
  const [from, to] = source;
  const dest = join(root, to);
  if (existsSync(dest) && readdirSync(dest).length && !existsSync(join(dest, MARKER)))
    throw new Error(`${dest} is not a tideline copy (no ${MARKER}); move it away first`);
  rmSync(dest, { recursive: true, force: true });
  cpSync(join(repo, from), dest, {
    recursive: true,
    filter: (path) => !SKIP.has(basename(path)) && !/\.test\.tsx?$/.test(path),
  });
  writeFileSync(
    join(dest, MARKER),
    `Copied from tideline \`${from}\` at ${sha} by \`pnpm vendor\`. Don't edit it here: change tideline, then run \`pnpm vendor\` again.\n`,
  );
}

// Run as a script, not imported by its test.
if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  const [dest, ...pkgs] = process.argv.slice(2);
  if (!dest || !pkgs.length) {
    console.error(`usage: pnpm vendor <dest> <${Object.keys(SOURCES).join("|")}>...`);
    process.exit(2);
  }
  const sha = execSync("git describe --always --dirty", { cwd: repo }).toString().trim();
  try {
    for (const pkg of pkgs) vendor(resolve(dest), pkg, sha);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
  console.log(`copied ${pkgs.join(", ")} at ${sha} into ${resolve(dest)}`);
}
