// `pnpm pack:check`: builds and packs every published package, then installs the tarballs into a
// scratch app outside the workspace (no workspace links, no transpilePackages) and proves each
// public entry point imports and typechecks. Same for the Django wheel, in a fresh venv.
// `--registry <version>`: the same checks on that version as published to npm and PyPI, in place
// of local builds (the release workflow's post-publish check).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const PACKAGES = [
  "packages/protocol",
  "packages/client",
  "packages/react",
  "packages/vue",
  "adapters/drizzle",
  "adapters/supabase",
  "packages/cli",
];
const ENTRIES = [
  "@tideline/protocol",
  "@tideline/protocol/server",
  "@tideline/protocol/demo",
  "@tideline/protocol/conformance",
  "@tideline/client",
  "@tideline/react",
  "@tideline/vue",
  "@tideline/drizzle",
  "@tideline/drizzle/schema",
  "@tideline/supabase",
  "@tideline/cli",
];
// Allowed in a tarball besides dist: npm always adds these.
const ALWAYS = /^(package\.json|README(\.md)?|LICENSE(\.md)?)$/i;
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$|\.test\.d\.ts$|(^|\/)[\w-]+-fixture\//;

const flag = process.argv.indexOf("--registry");
const published = flag < 0 ? undefined : process.argv[flag + 1];
if (flag >= 0 && !published) throw new Error("--registry needs a version");

const scratch = mkdtempSync(join(tmpdir(), "tideline-pack-check-"));
const failures: string[] = [];
const check = (ok: unknown, what: string) => ok || failures.push(what);

function run(cmd: string, cwd: string, capture = false, allowFail = false): string {
  console.log(`$ ${cmd}`);
  // shell: pnpm, npm and uv are .cmd shims on Windows.
  const r = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (r.status !== 0 && !allowFail) throw new Error(`failed (exit ${r.status}): ${cmd}`);
  return r.stdout ?? "";
}
const q = (path: string) => JSON.stringify(path);
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

// 1. Build and pack, or fetch the published tarballs.
if (!published) run(`pnpm ${PACKAGES.map((p) => `--filter ./${p}`).join(" ")} run build`, repo);
const tarballs = join(scratch, "tarballs");
mkdirSync(tarballs);
const deps: Record<string, string> = {};
for (const dir of PACKAGES) {
  // No --json: an older pnpm (9, as a pnpm-run caller puts on PATH) lacks it for pack.
  const before = new Set(readdirSync(tarballs));
  const name = json(join(repo, dir, "package.json")).name as string;
  if (published)
    run(`npm pack ${name}@${published} --pack-destination ${q(tarballs)}`, tarballs, true);
  else run(`pnpm pack --pack-destination ${q(tarballs)}`, join(repo, dir), true);
  const filename = readdirSync(tarballs).find((f) => !before.has(f));
  if (!filename) throw new Error(`pack made no tarball for ${name}`);
  deps[name] = `file:${resolve(tarballs, filename).replaceAll("\\", "/")}`;
  // A relative path: GNU tar reads "C:" in a Windows path as a remote host.
  const files = run(`tar -tzf ${q(filename)}`, tarballs, true)
    .split(/\s+/)
    .filter((line) => line && !line.endsWith("/"))
    .map((line) => line.replace(/^package\//, ""));
  check(files.length > 0, `${name}: empty tarball`);
  for (const path of files) {
    // The CLI's templates are files it copies into apps, so they ship as they are.
    const shipped = name === "@tideline/cli" && path.startsWith("templates/");
    check(
      path.startsWith("dist/") || ALWAYS.test(path) || shipped,
      `${name}: ${path} is outside dist`,
    );
    check(!TEST.test(path), `${name}: ships the test ${path}`);
  }
}

// 2. A scratch app with no workspace: real installs from the tarballs.
const devVersion = (dir: string, name: string) => {
  const m = json(join(repo, dir, "package.json"));
  return (m.devDependencies?.[name] ?? m.dependencies?.[name]) as string;
};
const app = join(scratch, "app");
mkdirSync(app);
writeFileSync(
  join(app, "package.json"),
  JSON.stringify(
    {
      name: "pack-check-app",
      private: true,
      type: "module",
      dependencies: {
        ...deps,
        react: devVersion("packages/react", "react"),
        vue: devVersion("packages/vue", "vue"),
        "drizzle-orm": devVersion("adapters/drizzle", "drizzle-orm"),
        pg: devVersion("adapters/drizzle", "pg"),
        "@supabase/supabase-js": devVersion("adapters/supabase", "@supabase/supabase-js"),
      },
      devDependencies: {
        typescript: devVersion(".", "typescript"),
        "@types/node": devVersion(".", "@types/node"),
        "@types/react": devVersion("packages/react", "@types/react"),
        "@types/pg": devVersion("adapters/drizzle", "@types/pg"),
      },
      // The tarballs depend on each other by version; point those at the tarballs too.
      overrides: Object.fromEntries(Object.keys(deps).map((name) => [name, `$${name}`])),
    },
    null,
    2,
  ),
);
writeFileSync(
  join(app, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      strict: true,
      module: "nodenext",
      target: "ES2022",
      lib: ["ES2022", "DOM"],
      types: ["node"],
      noEmit: true,
      // Our .d.ts files must be valid on their own: a broken import in them would otherwise be `any`.
      // Third-party declarations (drizzle-orm's other dialects) have errors of their own: filtered below.
      skipLibCheck: false,
    },
    include: ["smoke.ts"],
  }),
);
writeFileSync(
  join(app, "smoke.ts"),
  [
    ...ENTRIES.map((e, i) => `import * as m${i} from ${q(e)};`),
    `const entries: Record<string, object> = { ${ENTRIES.map((e, i) => `${q(e)}: m${i}`).join(", ")} };`,
    `for (const [name, m] of Object.entries(entries))`,
    `  if (Object.keys(m).length === 0) throw new Error(name + " exports nothing");`,
    // A few typed uses, so the declarations are exercised and not just resolved.
    `const run: (url: string) => Promise<{ name: string }[]> = m3.runConformance;`,
    `const id: string = m0.schema.$id;`,
    `void run; void id; void m7.recordChange; void m8.tidelineChanges; void m5.createTideline; void m6.createTideline;`,
    `console.log("imported", Object.keys(entries).length, "entry points");`,
  ].join("\n"),
);
run("npm install --no-audit --no-fund", app);
for (const name of Object.keys(deps)) {
  const manifest = readFileSync(join(app, "node_modules", name, "package.json"), "utf8");
  check(!/\bsrc\//.test(manifest), `${name}: published manifest points into src`);
  check(!manifest.includes("workspace:"), `${name}: published manifest keeps a workspace: range`);
  check(!("private" in JSON.parse(manifest)), `${name}: published manifest is private`);
}
const ours = run("npx tsc -p . --pretty false", app, true, true)
  .split(/\r?\n/)
  .filter((line) => /^(smoke\.ts|.*node_modules[\\/]@tideline[\\/])/.test(line));
check(ours.length === 0, `typecheck:\n  ${ours.join("\n  ")}`);
run("node smoke.ts", app);
// The CLI runs from the tarball and finds its templates there: a dry run on a Next + Drizzle app.
writeFileSync(join(app, "drizzle.config.ts"), "export default { schema: './schema.ts' }\n");
writeFileSync(join(app, "schema.ts"), "");
const manifest = json(join(app, "package.json"));
manifest.devDependencies.next = "16";
writeFileSync(join(app, "package.json"), JSON.stringify(manifest));
const plan = run("npx tideline init --dry-run", app, true);
check(plan.includes("would write lib/tideline/server.ts"), `tideline init --dry-run:\n${plan}`);

// 3. The Django wheel and sdist, then a fresh venv that installs the wheel and migrates.
const django = join(repo, "adapters/django");
const py = join(scratch, "py");
if (published) {
  // pip, not uv: uv has no download. --no-binary fetches the sdist alongside the wheel.
  const pip = `uvx pip download tideline-django==${published} --no-deps --dest ${q(py)}`;
  run(pip, scratch);
  run(`${pip} --no-binary :all:`, scratch);
} else run(`uv build --out-dir ${q(py)}`, django);
const wheel = readdirSync(py).find((f) => f.endsWith(".whl"));
const sdist = readdirSync(py).find((f) => f.endsWith(".tar.gz"));
if (!wheel || !sdist)
  throw new Error(`${published ? "PyPI" : "uv build"} gave no wheel or no sdist`);
const venv = join(scratch, "venv");
run(`uv venv --no-project ${q(venv)}`, scratch);
const python = join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
run(`uv pip install --python ${q(python)} ${q(join(py, wheel))}`, scratch);
writeFileSync(
  join(scratch, "check_wheel.py"),
  `import sys, tarfile, zipfile
from pathlib import Path

wheel, sdist, db = sys.argv[1:4]
failures = []
for label, names in (
    ("wheel", zipfile.ZipFile(wheel).namelist()),
    ("sdist", tarfile.open(sdist).getnames()),
):
    if not any(n.endswith("tideline_django/migrations/0001_initial.py") for n in names):
        failures.append(f"{label}: no migrations")
    for n in names:
        parts = Path(n).parts
        if "tests" in parts or "demo" in parts or Path(n).name.startswith("test_"):
            failures.append(f"{label}: ships {n}")

import django
from django.conf import settings

settings.configure(
    INSTALLED_APPS=["tideline_django"],
    DATABASES={"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": db}},
)
django.setup()
import tideline_django  # noqa: F401
from django.core.management import call_command
from django.db import connection

call_command("migrate", verbosity=0)
tables = connection.introspection.table_names()
if not [t for t in tables if t.startswith("tideline_")]:
    failures.append(f"migrate made no tideline tables: {tables}")
print("\\n".join(failures) or f"wheel ok: {sorted(t for t in tables if t.startswith('tideline_'))}")
sys.exit(1 if failures else 0)
`,
);
// -I: isolated, so nothing from the repo or the cwd shadows the installed wheel.
run(
  `${q(python)} -I ${q(join(scratch, "check_wheel.py"))} ${q(join(py, wheel))} ${q(join(py, sdist))} ${q(join(scratch, "db.sqlite3"))}`,
  scratch,
);

// 4. The Laravel package as Packagist ships it: its folder at HEAD through `git archive`, so its
// .gitattributes export-ignore applies (uncommitted changes are not in it). Then composer validate
// and the PSR-4 autoload in the Dockerfile's php image: PHP never runs on the host.
const archive = "laravel.tar";
run(`git archive --format=tar -o ${q(join(scratch, archive))} HEAD:adapters/laravel`, repo);
const shipped = run(`tar -tf ${archive}`, scratch, true)
  .split(/\s+/)
  .filter((line) => line && !line.endsWith("/"));
for (const path of ["composer.json", "src/Tideline.php", "src/TidelineServiceProvider.php"])
  check(shipped.includes(path), `tideline/laravel: no ${path}`);
check(
  shipped.some((path) => path.startsWith("database/migrations/")),
  "tideline/laravel: no migration",
);
for (const path of shipped)
  check(
    /^(src|database)\/|^(composer\.json|LICENSE)$/.test(path),
    `tideline/laravel: ships ${path}`,
  );
const image = "tideline-laravel-php";
run(`docker build -q --target php -t ${image} ${q(join(repo, "adapters/laravel"))}`, repo);
const classes = [
  "Tideline",
  "TidelineServiceProvider",
  "Pull",
  "Push",
  "CommandError",
  "ProtocolError",
  "Http\\SyncController",
]
  .map((c) => `\\Tideline\\Laravel\\${c}::class`)
  .join(", ");
const php = `require "vendor/autoload.php";
$missing = array_filter([${classes}], fn ($c) => ! class_exists($c));
if ($missing) { fwrite(STDERR, "not autoloaded: " . implode(", ", $missing) . "\\n"); exit(1); }
echo "autoload ok\\n";`;
const composer = spawnSync(
  "docker",
  [
    "run",
    "-i",
    "--rm",
    image,
    "sh",
    "-c",
    // No composer.lock in the archive: resolved as a host app would.
    `set -e; mkdir /pkg; cd /pkg; tar -x; composer validate --strict; composer install --no-dev --no-interaction --prefer-dist --no-progress -q; php -r '${php}'`,
  ],
  { input: readFileSync(join(scratch, archive)), stdio: ["pipe", "inherit", "inherit"] },
);
check(
  composer.status === 0,
  `tideline/laravel: composer validate or autoload failed (exit ${composer.status})`,
);

if (failures.length) {
  console.error(`\npack:check failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
rmSync(scratch, { recursive: true, force: true });
console.log("\npack:check passed");
