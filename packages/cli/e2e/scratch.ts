// Shared by the scripted runs of `tideline init` on scratch copies of Ollie's templates (keel,
// skiff). Each run skips, saying why, when its template or its database can't be reached.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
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
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.status !== 0) throw new Error(`failed (exit ${r.status}): ${cmd}\n${out.slice(-6000)}`);
  return out;
}

export const tideline = (args: string, cwd: string) => run(`node "${bin}" ${args}`, cwd);

/** Everything git sees in `dir`: tracked changes and new files, contents included. */
export const tree = (dir: string) => run("git add -A && git diff --cached --binary HEAD", dir);

/** A scratch copy of template `name`, once each of `services` (database URLs) answers:
 * TIDELINE_<NAME>_DIR when set, else a fresh clone of its GitHub repo. The reason instead, when a
 * service is down or there is no copy (no access to a private template). */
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

/** A template's GitHub repo, read with TIDELINE_TEMPLATE_TOKEN when set (a private template in
 * CI), passed in git's environment so it never shows in a command line or an error. */
function cloneEnv(): Record<string, string> {
  const token = process.env.TIDELINE_TEMPLATE_TOKEN;
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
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
          // Fail rather than ask for a password: a private template is skipped without access.
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          ...cloneEnv(),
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
