// One version for every package (D18). Run from the repo root:
//   pnpm changeset <args>                 Changesets; after `version`, syncs tideline-django and
//                                         folds the package changelogs into CHANGELOG.md
//   node scripts/release.ts check         fails when any package's version differs (in `pnpm lint`)
//   node scripts/release.ts needs-changeset <base>
//                                         fails when this branch changes a package without a changeset
//   node scripts/release.ts split-laravel <remote> <tag> [--dry-run]
//                                         pushes adapters/laravel, alone at the root, to Packagist's
//                                         split repo: its main, and <tag>
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const manifest = (dir: string) =>
  JSON.parse(read(`${dir}/package.json`)) as { name: string; version: string; private?: boolean };
// The versioned packages: every non-private manifest under packages/ and adapters/ (npm, and
// @tideline/laravel, whose manifest only carries the version Packagist's tag takes). The fixed
// group in .changeset/config.json must name the same set (`check`).
const PACKAGES = ["packages", "adapters"].flatMap((top) =>
  readdirSync(join(repo, top))
    .map((d) => `${top}/${d}`)
    .filter((d) => existsSync(join(repo, d, "package.json")) && !manifest(d).private),
);
const DJANGO = "adapters/django";
const PY_VERSION = /^version = "([^"]*)"$/m;
const LOCK_ENTRY = /(name = "tideline-django"\r?\nversion = ")([^"]*)"/;

type Python = { pyproject: string; lock: string };

export function setPythonVersion({ pyproject, lock }: Python, version: string): Python {
  // shortcut: a semver prerelease (0.2.0-beta.1) is not PEP 440; map it if prereleases are ever cut.
  return {
    pyproject: pyproject.replace(PY_VERSION, `version = "${version}"`),
    lock: lock.replace(LOCK_ENTRY, `$1${version}"`),
  };
}

export function versionProblems({ js, pyproject, lock }: Python & { js: Record<string, string> }) {
  const [first, ...rest] = Object.entries(js);
  const version = first[1];
  const problems = rest
    .filter(([, v]) => v !== version)
    .map(([name, v]) => `${name} is ${v}, ${first[0]} is ${version}`);
  const py = PY_VERSION.exec(pyproject)?.[1];
  if (py !== version) problems.push(`tideline-django is ${py}, ${first[0]} is ${version}`);
  const locked = LOCK_ENTRY.exec(lock)?.[2];
  if (locked !== py) problems.push(`uv.lock has tideline-django ${locked}, pyproject has ${py}`);
  return problems;
}

// Changesets writes CHANGELOG.md in each package; the repo keeps one, newest version on top.
export function foldChangelog(root: string, version: string, packages: [string, string][]) {
  const sections = packages.flatMap(([name, text]) => {
    const body = text
      .replace(/^[\s\S]*?^## .*$/m, "")
      .trim()
      .replace(/^(#{3,}) /gm, "#$1 ");
    return body ? [`### ${name}\n\n${body}\n`] : [];
  });
  const entry = `## ${version}\n\n${sections.join("\n")}\n`;
  const at = root.search(/^## /m);
  return at < 0
    ? `${root.trimEnd()}\n\n${entry.trimEnd()}\n`
    : root.slice(0, at) + entry + root.slice(at);
}

const EXEMPT =
  /\.md$|\.test\.[cm]?[jt]sx?$|(^|\/)[\w-]+-fixture\/|^adapters\/[^/]+\/(demo|tests)\//;

export function needsChangeset(files: string[]) {
  if (files.some((f) => /^\.changeset\/[^/]+\.md$/.test(f) && !f.endsWith("README.md")))
    return false;
  const roots = [...PACKAGES, DJANGO].map((p) => `${p}/`);
  return files.some((f) => roots.some((r) => f.startsWith(r)) && !EXEMPT.test(f));
}

// `git diff --name-status` lines. A rename or copy touches both paths; a changeset counts only
// when this branch adds it.
export function changedFiles(nameStatus: string) {
  return nameStatus
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [status, ...paths] = line.split("\t");
      return paths.filter((p) => status === "A" || !p.startsWith(".changeset/"));
    });
}

// Packagist reads a package from a git repo's root and tags. subtree split rebuilds the same
// commits from the same history, so each release fast-forwards the split's main.
export function splitTo(cwd: string, prefix: string, remote: string, tag: string, dryRun: boolean) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const sha = git("subtree", "split", "-q", `--prefix=${prefix}`, "HEAD");
  console.log(`${prefix} at ${tag} is ${sha}`);
  const refs = [`${sha}:refs/heads/main`, `${sha}:refs/tags/${tag}`];
  // Between releases the package's version is the last one, already tagged: a dry run checks main only.
  if (dryRun && git("ls-remote", "--tags", remote, `refs/tags/${tag}`)) {
    console.log(`${tag} is already in the split repo: the dry run pushes main only`);
    refs.pop();
  }
  // --atomic: main and the tag land together or not at all.
  execFileSync("git", ["push", "--atomic", ...(dryRun ? ["--dry-run"] : []), remote, ...refs], {
    cwd,
    stdio: "inherit",
  });
}

function sync() {
  const version = manifest(PACKAGES[0]).version;
  const python = setPythonVersion(
    { pyproject: read(`${DJANGO}/pyproject.toml`), lock: read(`${DJANGO}/uv.lock`) },
    version,
  );
  writeFileSync(join(repo, DJANGO, "pyproject.toml"), python.pyproject);
  writeFileSync(join(repo, DJANGO, "uv.lock"), python.lock);
  const logged = PACKAGES.filter((dir) => existsSync(join(repo, dir, "CHANGELOG.md")));
  if (logged.length === 0) return;
  const folded = foldChangelog(
    read("CHANGELOG.md"),
    version,
    logged.map((dir) => [manifest(dir).name, read(`${dir}/CHANGELOG.md`)]),
  );
  writeFileSync(join(repo, "CHANGELOG.md"), folded);
  for (const dir of logged) rmSync(join(repo, dir, "CHANGELOG.md"));
}

// Only as a script, so the tests can import the functions above.
const [command, ...args] =
  process.argv[1] === fileURLToPath(import.meta.url) ? process.argv.slice(2) : [];
if (command === "changeset") {
  const bin = createRequire(import.meta.url).resolve("@changesets/cli/bin.js");
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: repo, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
  if (args[0] === "version") sync();
} else if (command === "check") {
  const problems = versionProblems({
    js: Object.fromEntries(PACKAGES.map((d) => [manifest(d).name, manifest(d).version])),
    pyproject: read(`${DJANGO}/pyproject.toml`),
    lock: read(`${DJANGO}/uv.lock`),
  });
  const fixed = (JSON.parse(read(".changeset/config.json")) as { fixed: string[][] }).fixed[0];
  const names = PACKAGES.map((d) => manifest(d).name);
  if (fixed.toSorted().join() !== names.toSorted().join())
    problems.push(`.changeset/config.json's fixed group is not ${names.join(", ")}`);
  for (const p of problems) console.error(`version mismatch: ${p}`);
  if (problems.length) {
    console.error(
      "Every package ships at one version: run `pnpm changeset version`, never edit by hand.",
    );
    process.exit(1);
  }
} else if (command === "needs-changeset") {
  const diff = execFileSync("git", ["diff", "--name-status", `${args[0]}...HEAD`], {
    cwd: repo,
    encoding: "utf8",
  });
  if (needsChangeset(changedFiles(diff))) {
    console.error("This branch changes a package but adds no changeset: run `pnpm changeset`.");
    process.exit(1);
  }
} else if (command === "split-laravel") {
  splitTo(repo, "adapters/laravel", args[0], args[1], args[2] === "--dry-run");
} else if (command) {
  console.error(`unknown command: ${command}`);
  process.exit(1);
}
