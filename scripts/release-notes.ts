// `node scripts/release-notes.ts <tag>`: prints the CHANGELOG.md entry for the release tag, the
// GitHub release's body. Fails when the tag isn't `v` + the packages' shared version, or when the
// changelog has no entry for it, so the release workflow stops before it publishes anything.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function releaseNotes(changelog: string, tag: string, version: string): string {
  if (tag !== `v${version}`) throw new Error(`tag ${tag} is not the packages' version ${version}`);
  const lines = changelog.split(/\r?\n/);
  const start = lines.indexOf(`## ${version}`);
  if (start < 0) throw new Error(`CHANGELOG.md has no entry for ${version}`);
  const next = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines
    .slice(start + 1, next < 0 ? undefined : next)
    .join("\n")
    .trim();
}

if (import.meta.filename === resolve(process.argv[1] ?? "")) {
  const repo = resolve(import.meta.dirname, "..");
  const read = (path: string) => readFileSync(join(repo, path), "utf8");
  const { version } = JSON.parse(read("packages/protocol/package.json")) as { version: string };
  try {
    console.log(releaseNotes(read("CHANGELOG.md"), process.argv[2] ?? `v${version}`, version));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
