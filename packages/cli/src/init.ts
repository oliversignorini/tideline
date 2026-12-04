// `tideline init`: finds the app's stack and writes tideline's glue into it (docs/install/). It only
// creates files and appends marked blocks; a file already there, or a block already appended, is
// left alone and reported, so a second run changes nothing.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export type Stack = "django" | "drizzle";

export interface Found {
  stack: Stack;
  /** The folder holding manage.py (django) or drizzle.config (drizzle), relative to the root. */
  api: string;
  /** The Next app the browser half goes in, relative to the root; null when there is none. */
  web: string | null;
}

export interface Step {
  path: string;
  /** create: a new file. append: a block added to the end of a file. exists: a file left alone.
   * present: a file that already has tideline's block. */
  action: "create" | "append" | "exists" | "present";
}

export interface Result {
  found: Found;
  steps: Step[];
  /** Commands for the packages it doesn't install itself. */
  install: string[];
  /** What to do next, in order. */
  next: string[];
}

const TEMPLATES = resolve(import.meta.dirname, "../templates");
/** Marks a block init appended, so it isn't appended again. */
const MARKER = "tideline (`tideline init`)";

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const template = (name: string) => readFileSync(join(TEMPLATES, name), "utf8");
const posix = (path: string) => path.replaceAll("\\", "/") || ".";

function nextDeps(dir: string): boolean {
  try {
    const pkg = JSON.parse(read(join(dir, "package.json")));
    return Boolean(pkg.dependencies?.next ?? pkg.devDependencies?.next);
  } catch {
    return false;
  }
}

const namesDjango = (dir: string) =>
  existsSync(join(dir, "manage.py")) &&
  ["pyproject.toml", ...readdirSync(dir).filter((f) => /^requirements.*\.txt$/.test(f))].some((f) =>
    /\bdjango\b/i.test(read(join(dir, f))),
  );

const drizzleConfig = (dir: string) =>
  ["ts", "js", "mjs", "cjs", "mts", "cts"]
    .map((ext) => join(dir, `drizzle.config.${ext}`))
    .find(existsSync);

/** The root itself, then each folder under apps/ (keel's monorepo layout). */
function candidates(root: string): string[] {
  const apps = join(root, "apps");
  const nested = existsSync(apps) ? readdirSync(apps).map((name) => join(apps, name)) : [];
  return [root, ...nested];
}

/** What the root holds; throws, saying what it looked for, when it is neither stack. */
export function detect(root: string, stack?: Stack): Found {
  const dirs = candidates(root);
  const rel = (dir: string) => posix(relative(root, dir));
  // --stack skips the checks that tell the stacks apart: any manage.py, or the root as it is.
  if (stack === undefined || stack === "django") {
    const api = dirs.find(stack ? (d) => existsSync(join(d, "manage.py")) : namesDjango);
    if (api) {
      const web = dirs.find((d) => d !== api && nextDeps(d));
      return { stack: "django", api: rel(api), web: web ? rel(web) : null };
    }
  }
  if (stack === undefined || stack === "drizzle") {
    if (stack || (drizzleConfig(root) && nextDeps(root)))
      return { stack: "drizzle", api: ".", web: "." };
  }
  const wanted = {
    django:
      "Django, here or in apps/*: manage.py and a pyproject.toml or requirements*.txt naming django",
    drizzle: "Drizzle on Next, here: drizzle.config.* and next in package.json",
  };
  const looked = stack ? [wanted[stack]] : Object.values(wanted);
  throw new Error(
    `No ${stack ?? "Django or Drizzle"} app in ${root}. Looked for:\n` +
      looked.map((l) => `  - ${l}`).join("\n"),
  );
}

/** A file to write: `create` makes it if missing, `append` adds a marked block if missing. */
type Write = { path: string; mode: "create" | "append"; text: string };

function djangoWrites(root: string, found: Found): Write[] {
  const api = join(root, found.api);
  const module = /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+)["']/.exec(
    read(join(api, "manage.py")),
  )?.[1];
  if (!module) throw new Error(`No DJANGO_SETTINGS_MODULE in ${join(api, "manage.py")}`);
  // A settings package (config.settings.dev): its base.py holds what every environment shares.
  const parts = module.split(".");
  const pkg = join(api, ...parts.slice(0, -1));
  const settings = existsSync(join(pkg, "base.py"))
    ? join(pkg, "base.py")
    : join(api, ...parts) + ".py";
  const urlconf = /ROOT_URLCONF\s*=\s*["']([\w.]+)["']/.exec(read(settings))?.[1];
  if (!urlconf) throw new Error(`No ROOT_URLCONF in ${settings}`);
  // The appended block extends INSTALLED_APPS, so it must be defined in the same file.
  if (!/^INSTALLED_APPS\s*=/m.test(read(settings)))
    throw new Error(`No INSTALLED_APPS in ${settings}: add tideline_django by hand`);
  const urls = join(api, ...urlconf.split(".")) + ".py";
  // The hooks sit beside the URLconf, in the project's own package.
  const hooksModule = [...urlconf.split(".").slice(0, -1), "tideline"].join(".");
  const hooks = join(api, ...hooksModule.split(".")) + ".py";
  // Under the API's own version prefix when it has one (keel's Next proxy forwards /api/v1/).
  const prefix = /["']api\/v1\/["']/.test(read(urls)) ? "api/v1/tideline/" : "tideline/";
  const fill = (text: string) =>
    text
      .replaceAll("__HOOKS_MODULE__", hooksModule)
      .replaceAll("__HOOKS_FILE__", posix(relative(api, hooks)))
      .replaceAll("__URL_PREFIX__", prefix);
  // keel serves the stream from its own URLconf, beside the main one.
  const stream = join(dirname(urls), "urls_stream.py");
  return [
    { path: hooks, mode: "create", text: fill(template("django/tideline.py")) },
    { path: settings, mode: "append", text: fill(template("django/settings.append.py")) },
    { path: urls, mode: "append", text: fill(template("django/urls.append.py")) },
    ...(existsSync(stream)
      ? [{ path: stream, mode: "append" as const, text: fill(template("django/urls.append.py")) }]
      : []),
    ...webWrites(root, found, `/${prefix.replace(/\/$/, "")}`),
  ];
}

function drizzleWrites(root: string, found: Found): Write[] {
  const file = drizzleConfig(root);
  if (!file) throw new Error(`No drizzle.config.* in ${root}`);
  const config = read(file);
  const schema = /schema\s*:\s*["']([^"']+)["']/.exec(config)?.[1];
  if (!schema || !existsSync(join(root, schema)) || !/\.[cm]?[jt]s$/.test(schema))
    throw new Error(
      `drizzle.config's schema must name one schema file, as skiff's does (found ${schema ?? "none"})`,
    );
  return [
    {
      path: join(root, "lib/tideline/server.ts"),
      mode: "create",
      text: template("drizzle/server.ts"),
    },
    {
      path: join(root, "app/api/tideline/[...path]/route.ts"),
      mode: "create",
      text: template("drizzle/route.ts"),
    },
    { path: join(root, schema), mode: "append", text: template("drizzle/schema.append.ts") },
    ...webWrites(root, found, "/api/tideline"),
  ];
}

function webWrites(root: string, found: Found, url: string): Write[] {
  if (found.web === null) return [];
  return [
    {
      path: join(root, found.web, "lib/tideline/client.tsx"),
      mode: "create",
      text: template("web/client.tsx").replaceAll("__TIDELINE_URL__", url),
    },
  ];
}

/** `pnpm add`, `npm install` or `yarn add`, after the lockfile found walking up from `dir`. */
function jsAdd(root: string, dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, "pnpm-lock.yaml"))) return "pnpm add";
    if (existsSync(join(d, "yarn.lock"))) return "yarn add";
    if (d === root || d === dirname(d)) return "npm install";
  }
}

function commands(root: string, found: Found): Pick<Result, "install" | "next"> {
  const inDir = (dir: string, cmd: string) => (dir === "." ? cmd : `cd ${dir} && ${cmd}`);
  if (found.stack === "drizzle") {
    const add = jsAdd(root, root);
    const pm = add.split(" ")[0];
    return {
      install: [`${add} @tideline/drizzle @tideline/client @tideline/react`],
      next: [
        "Fill the three hooks in lib/tideline/server.ts: authenticate, canRead, canWrite.",
        `Make the migration for tideline's tables and apply it: ${pm} run db:generate && ${pm} run db:migrate.`,
        "Wrap a page in <TidelineSync> (lib/tideline/client.tsx) and swap the example collection and command for your own.",
      ],
    };
  }
  const api = join(root, found.api);
  const uv = existsSync(join(api, "uv.lock"));
  const py = uv ? "uv add tideline-django" : "pip install tideline-django";
  return {
    install: [
      inDir(found.api, py),
      ...(found.web === null
        ? []
        : [
            inDir(
              found.web,
              `${jsAdd(root, join(root, found.web))} @tideline/client @tideline/react`,
            ),
          ]),
    ],
    next: [
      "Fill the three hooks in the tideline.py init wrote: user, can_read, can_write.",
      `Create tideline's tables: ${inDir(found.api, `${uv ? "uv run " : ""}python manage.py migrate`)}.`,
      found.web === null
        ? "No Next app found beside Django, so no browser half was written: point a browser client (@tideline/client) at the mount, and swap the example kind and command for your own."
        : "Wrap a page in <TidelineSync> (lib/tideline/client.tsx) and swap the example kind and command for your own.",
      // keel's Next proxy sends only the paths it names to the stream service; without this the stream 503s and the client polls.
      ...(found.web !== null && existsSync(join(root, found.web, "lib/api/internal-origins.ts"))
        ? [
            `Route tideline's stream in ${found.web}/lib/api/internal-origins.ts: replace isJobStreamPath with an isStreamPath that also matches /tideline/stream$ (step 7 of https://github.com/oliversignorini/tideline/blob/main/docs/install/keel.md).`,
          ]
        : []),
    ],
  };
}

/** Writes tideline's glue into the app at `root` (nothing with `dryRun`) and says what it did. */
export function init(root: string, opts: { stack?: Stack; dryRun?: boolean } = {}): Result {
  root = resolve(root);
  const found = detect(root, opts.stack);
  const writes = found.stack === "django" ? djangoWrites(root, found) : drizzleWrites(root, found);
  const steps = writes.map(({ path, mode, text }): Step => {
    const rel = posix(relative(root, path));
    if (mode === "create" && existsSync(path)) return { path: rel, action: "exists" };
    if (mode === "append" && read(path).includes(MARKER)) return { path: rel, action: "present" };
    if (!opts.dryRun) {
      mkdirSync(dirname(path), { recursive: true });
      const file = read(path);
      // One blank line between the file and the block.
      writeFileSync(path, mode === "append" && file.trim() ? `${file.trimEnd()}\n\n${text}` : text);
    }
    return { path: rel, action: mode };
  });
  return { found, steps, ...commands(root, found) };
}
