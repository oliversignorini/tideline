import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { detect, init } from "./init.ts";

/** A scratch app made of `files` (path: contents). */
function app(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tideline-cli-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** Every file under `root`, path to contents. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(root, path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return out;
}

// The shape of skiff: Next, Drizzle, `@/` paths.
const SKIFF = {
  "package.json": JSON.stringify({ dependencies: { next: "16", "drizzle-orm": "0.45" } }),
  "pnpm-lock.yaml": "",
  "drizzle.config.ts": "export default { schema: './lib/db/schema.ts', out: './drizzle' }\n",
  "lib/db/schema.ts": "export const notes = 1\n",
};

// The shape of keel: Django in apps/api, Next in apps/web, settings as a package.
const KEEL = {
  "package.json": JSON.stringify({ private: true }),
  "pnpm-lock.yaml": "",
  "apps/api/manage.py": 'os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings.dev")\n',
  "apps/api/pyproject.toml": '[project]\ndependencies = ["django~=6.1"]\n',
  "apps/api/uv.lock": "",
  "apps/api/config/__init__.py": "",
  "apps/api/config/settings/__init__.py": "",
  "apps/api/config/settings/base.py": 'ROOT_URLCONF = "config.urls"\nINSTALLED_APPS = []\n',
  "apps/api/config/settings/dev.py": "from .base import *\n",
  "apps/api/config/urls.py":
    'from django.urls import path\n\nurlpatterns = [path("api/v1/", api.urls)]\n',
  "apps/api/config/urls_stream.py": "from django.urls import path\n\nurlpatterns = []\n",
  "apps/web/package.json": JSON.stringify({ dependencies: { next: "15", react: "19" } }),
};

describe("detect", () => {
  it("finds Drizzle on Next", () => {
    expect(detect(app(SKIFF))).toMatchObject({ stack: "drizzle" });
  });

  it("finds Django, with its web app beside it", () => {
    expect(detect(app(KEEL))).toMatchObject({
      stack: "django",
      api: "apps/api",
      web: "apps/web",
    });
  });

  it("refuses anything else, naming what it looked for", () => {
    expect(() => detect(app({ "package.json": "{}" }))).toThrow(/manage\.py.*drizzle\.config/s);
  });

  it("refuses a manage.py whose project doesn't name django", () => {
    expect(() =>
      detect(app({ "manage.py": "", "pyproject.toml": '[project]\ndependencies = ["flask"]\n' })),
    ).toThrow(/manage\.py/);
  });

  it("takes --stack over what it sees, and still refuses a stack that isn't there", () => {
    expect(() => detect(app(SKIFF), "django")).toThrow(/manage\.py/);
  });

  it("--stack skips the checks that pick a stack: next in a parent workspace, django pinned elsewhere", () => {
    expect(detect(app({ ...SKIFF, "package.json": "{}" }), "drizzle")).toMatchObject({
      stack: "drizzle",
      api: ".",
    });
    expect(detect(app({ "manage.py": "", "setup.cfg": "django" }), "django")).toMatchObject({
      stack: "django",
      api: ".",
    });
  });
});

describe("init on a skiff-shaped app", () => {
  it("writes the route, the hooks, the provider and the schema line", () => {
    const root = app(SKIFF);
    const result = init(root);
    const files = snapshot(root);
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining([
        "app/api/tideline/[...path]/route.ts",
        "lib/tideline/server.ts",
        "lib/tideline/client.tsx",
      ]),
    );
    expect(files["lib/db/schema.ts"]).toMatch(
      /^export const notes = 1\n[\s\S]*@tideline\/drizzle\/schema/,
    );
    // Each hook fails closed until filled.
    const hooks = files["lib/tideline/server.ts"]!;
    expect(hooks).toMatch(/authenticate[\s\S]*TODO[\s\S]*return null/);
    expect(hooks).toMatch(/canRead[\s\S]*TODO[\s\S]*false/);
    expect(hooks).toMatch(/canWrite[\s\S]*TODO[\s\S]*false/);
    expect(files["lib/tideline/client.tsx"]).toContain('"/api/tideline"');
    expect(result.install).toEqual(["pnpm add @tideline/drizzle @tideline/client @tideline/react"]);
    expect(result.next).toHaveLength(3);
    expect(result.next[1]).toContain("pnpm run db:generate && pnpm run db:migrate");
  });

  it("gives the next steps in the app's own package manager", () => {
    const npm: Record<string, string> = { ...SKIFF, "package-lock.json": "{}" };
    delete npm["pnpm-lock.yaml"];
    const result = init(app(npm));
    expect(result.install[0]).toMatch(/^npm install /);
    expect(result.next[1]).toContain("npm run db:generate && npm run db:migrate");
  });

  it("changes nothing the second time, and says so", () => {
    const root = app(SKIFF);
    init(root);
    const before = snapshot(root);
    const again = init(root);
    expect(snapshot(root)).toEqual(before);
    expect(again.steps.every((s) => s.action === "exists" || s.action === "present")).toBe(true);
  });

  it("never overwrites a file that is already there", () => {
    const root = app({ ...SKIFF, "lib/tideline/server.ts": "mine\n" });
    const result = init(root);
    expect(readFileSync(join(root, "lib/tideline/server.ts"), "utf8")).toBe("mine\n");
    expect(result.steps).toContainEqual({ path: "lib/tideline/server.ts", action: "exists" });
  });

  it("refuses a schema that isn't one file, before writing anything", () => {
    const root = app({
      ...SKIFF,
      "drizzle.config.ts": "export default { schema: './lib/db/schema/*.ts' }\n",
    });
    const before = snapshot(root);
    expect(() => init(root)).toThrow(/one schema file/);
    expect(snapshot(root)).toEqual(before);
  });

  it("writes nothing on a dry run, but plans the same steps", () => {
    const root = app(SKIFF);
    const before = snapshot(root);
    const dry = init(root, { dryRun: true });
    expect(snapshot(root)).toEqual(before);
    expect(dry.steps.map((s) => [s.path, s.action])).toEqual(
      init(root).steps.map((s) => [s.path, s.action]),
    );
  });
});

describe("init on a keel-shaped app", () => {
  it("writes the hooks next to the URLconf and mounts them in settings and both URLconfs", () => {
    const root = app(KEEL);
    const result = init(root);
    const files = snapshot(root);
    const hooks = files["apps/api/config/tideline.py"]!;
    expect(hooks).toMatch(/def user\([\s\S]*TODO[\s\S]*return None/);
    expect(hooks).toMatch(/def can_read\([\s\S]*TODO[\s\S]*return False/);
    expect(hooks).toMatch(/def can_write\([\s\S]*TODO[\s\S]*return False/);
    const settings = files["apps/api/config/settings/base.py"]!;
    expect(settings).toMatch(/^ROOT_URLCONF/);
    expect(settings).toContain('"tideline_django"');
    expect(settings).toContain('"CAN_READ": "config.tideline.can_read"');
    expect(files["apps/api/config/settings/dev.py"]).toBe("from .base import *\n");
    for (const urls of ["apps/api/config/urls.py", "apps/api/config/urls_stream.py"])
      expect(files[urls]).toContain('path("api/v1/tideline/", tideline_api.urls)');
    expect(files["apps/web/lib/tideline/client.tsx"]).toContain('"/api/v1/tideline"');
    expect(result.install).toEqual([
      "cd apps/api && uv add tideline-django",
      "cd apps/web && pnpm add @tideline/client @tideline/react",
    ]);
    // uv add installs into the project's venv, so migrate runs there too.
    expect(result.next[1]).toContain("cd apps/api && uv run python manage.py migrate");
  });

  it("refuses settings without INSTALLED_APPS, before writing anything", () => {
    const root = app({
      ...KEEL,
      "apps/api/config/settings/base.py": 'ROOT_URLCONF = "config.urls"\n',
    });
    const before = snapshot(root);
    expect(() => init(root)).toThrow(/INSTALLED_APPS/);
    expect(snapshot(root)).toEqual(before);
  });

  it("is a no-op the second time", () => {
    const root = app(KEEL);
    init(root);
    const before = snapshot(root);
    init(root);
    expect(snapshot(root)).toEqual(before);
  });

  it("finds the api/v1/ prefix in a single-quoted path()", () => {
    const root = app({
      ...KEEL,
      "apps/api/config/urls.py":
        "from django.urls import path\n\nurlpatterns = [path('api/v1/', api.urls)]\n",
    });
    init(root);
    expect(snapshot(root)["apps/api/config/urls.py"]).toContain('path("api/v1/tideline/"');
  });

  it("tells a keel web app to route tideline's stream in its proxy", () => {
    const root = app({ ...KEEL, "apps/web/lib/api/internal-origins.ts": "export {}\n" });
    const result = init(root);
    expect(result.next.at(-1)).toMatch(/apps\/web\/lib\/api\/internal-origins\.ts.*isStreamPath/);
    expect(init(app(KEEL)).next).toHaveLength(3);
  });

  it("mounts at tideline/ when the project has no api/v1/ prefix, and runs from the api folder", () => {
    const root = app({
      "manage.py": 'os.environ.setdefault("DJANGO_SETTINGS_MODULE", "mysite.settings")\n',
      "requirements.txt": "Django==6.1\n",
      "mysite/__init__.py": "",
      "mysite/settings.py": 'ROOT_URLCONF = "mysite.urls"\nINSTALLED_APPS = []\n',
      "mysite/urls.py": "urlpatterns = []\n",
    });
    const result = init(root);
    const files = snapshot(root);
    expect(files["mysite/settings.py"]).toContain('"USER": "mysite.tideline.user"');
    expect(files["mysite/urls.py"]).toContain('path("tideline/", tideline_api.urls)');
    expect(result.install).toEqual(["pip install tideline-django"]);
    expect(result.next[2]).toMatch(/no browser half/i);
  });
});
