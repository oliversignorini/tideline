// Shared by the scripted runs of `tideline init` on scratch copies of Ollie's templates (keel,
// skiff). Each run skips, saying why, when its template or its database can't be reached.
// TIDELINE_PUBLISHED=<version> runs each install guide (docs/install/) as written instead: its
// install commands and `pnpm dlx @tideline/cli init`, all from the registries at that version.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const repo = resolve(import.meta.dirname, "../../..");
export const fixtures = (name: string) => join(import.meta.dirname, `${name}-fixture`);
const bin = join(repo, "packages/cli/src/bin/tideline.ts");

/** Runs `cmd` in `cwd` (a shell, for the .cmd shims on Windows); throws with its output on failure. */
export function run(cmd: string, cwd: string, env: Record<string, string> = {}): string {
  const r = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    // Plain output, so the runs' summaries match as text under CI's FORCE_COLOR.
    env: { ...process.env, FORCE_COLOR: undefined, NO_COLOR: "1", ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.status !== 0) throw new Error(`failed (exit ${r.status}): ${cmd}\n${out.slice(-6000)}`);
  return out;
}

/** `v` when it is a release version (it goes into shell commands), undefined when unset. */
export function version(v: string | undefined): string | undefined {
  if (v && !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(v))
    throw new Error(`TIDELINE_PUBLISHED: not a version: ${v}`);
  return v || undefined;
}

/** The released version to run the guides against, or undefined for this checkout. */
export const published = version(process.env.TIDELINE_PUBLISHED);

export const tideline = (args: string, cwd: string) =>
  run(published ? `pnpm dlx @tideline/cli@${published} ${args}` : `node "${bin}" ${args}`, cwd);

/** Guide `name`'s install commands (the sh block under "1. Install the packages"), each package
 * pinned to `version`. */
export const guideInstall = (name: string, version: string): string[] =>
  installCommands(readFileSync(join(repo, `docs/install/${name}.md`), "utf8"), version, name);

/** The commands in `guide`'s first sh block under "1. Install the packages", up to the next `## `
 * heading, comment lines dropped and each package pinned to `version`. */
export function installCommands(guide: string, version: string, name = "guide"): string[] {
  const section = guide.split(/^## /m).find((s) => s.startsWith("1. Install the packages\n"));
  const block = section && /^```sh\n([\s\S]*?)^```/m.exec(section)?.[1];
  if (!block) throw new Error(`${name}: no sh block under "1. Install the packages"`);
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) =>
      line
        .replace(/(@tideline\/[\w-]+)/g, `$1@${version}`)
        .replace(/\btideline-django\b/g, `tideline-django==${version}`),
    );
}

/** Everything git sees in `dir`: tracked changes and new files, contents included. */
export const tree = (dir: string) => run("git add -A && git diff --cached --binary HEAD", dir);

/** A scratch copy of template `name`, once each of `services` (database URLs) answers:
 * TIDELINE_<NAME>_DIR when set, else a fresh clone of its GitHub repo. The reason instead, when a
 * service is down or there is no copy (a failed clone). */
export async function template(
  name: string,
  services: string[],
): Promise<{ dir: string } | { skip: string }> {
  const found = await copy(name, services);
  // CI's e2e job (.github/workflows/init-e2e.yml) sets it: there a skip is a failure.
  if ("skip" in found && process.env.TIDELINE_E2E_REQUIRED)
    throw new Error(`${name}: ${found.skip}`);
  return found;
}

async function copy(name: string, services: string[]): Promise<{ dir: string } | { skip: string }> {
  for (const url of services)
    if (!(await answers(url))) return { skip: `nothing answers at ${url}` };
  const scratch = mkdtempSync(join(tmpdir(), `tideline-init-${name}-`));
  const dir = join(scratch, name);
  const local = process.env[`TIDELINE_${name.toUpperCase()}_DIR`];
  try {
    if (local)
      cpSync(local, dir, {
        recursive: true,
        filter: (path) => !/[\\/](node_modules|\.venv|\.next)$/.test(path),
      });
    else
      run(
        `git clone -q --depth 1 https://github.com/oliversignorini/${name}.git ${name}`,
        scratch,
        {
          // Fail rather than ask for a password: the templates are public, cloned anonymously.
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
        },
      );
    // A fresh commit to diff against, whatever state the source was in.
    run("git add -A && git -c user.name=t -c user.email=t@t commit -qm scratch --allow-empty", dir);
    return { dir };
  } catch (error) {
    return { skip: `no copy of ${name}: ${(error as Error).message.split("\n")[0]}` };
  }
}

/** Whether something answers on `url`'s host and port. */
export function answers(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((done) => {
    const socket = connect({ host: hostname, port: Number(port) }, () => {
      socket.end();
      done(true);
    });
    socket.on("error", () => done(false));
    socket.setTimeout(2000, () => {
      socket.destroy();
      done(false);
    });
  });
}

export const postgresUrl =
  process.env.TIDELINE_TEST_POSTGRES_URL ?? "postgres://postgres@127.0.0.1:5432/postgres";
export const redisUrl = process.env.TIDELINE_TEST_REDIS_URL ?? "redis://127.0.0.1:6379/0";

/** Builds and packs `dirs` (workspace packages); returns their tarballs' paths by package name. */
export function tarballs(dirs: string[]): Record<string, string> {
  const out = mkdtempSync(join(tmpdir(), "tideline-init-tarballs-"));
  run(`pnpm ${dirs.map((d) => `--filter ./${d}`).join(" ")} run build`, repo);
  const paths: Record<string, string> = {};
  for (const dir of dirs) {
    const before = new Set(readdirSync(out));
    run(`pnpm pack --pack-destination "${out}"`, join(repo, dir));
    const file = readdirSync(out).find((f) => !before.has(f))!;
    const name = `@tideline/${file.replace(/^tideline-|-\d.*$/g, "")}`;
    paths[name] = join(out, file).replaceAll("\\", "/");
  }
  return paths;
}
