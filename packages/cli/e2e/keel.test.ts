// `tideline init` on a scratch copy of keel (Django in apps/api, Next in apps/web, Postgres, Redis):
// a dry run writes nothing, a second run changes nothing, the glue passes keel's own lint, and once
// the three hooks are filled (keel-fixture/tideline.py) widgets sync through the mount it added.
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  fixtures,
  guideInstall,
  postgresUrl,
  published,
  redisUrl,
  repo,
  run,
  template,
  tideline,
  tree,
} from "./scratch.ts";

const source = await template("keel", [postgresUrl, redisUrl]);
const skip = "skip" in source && source.skip;
if (skip) console.warn(`keel: skipped (${skip})`);

describe.skipIf(Boolean(skip))("tideline init on keel", { timeout: 15 * 60_000 }, () => {
  const root = "dir" in source ? source.dir : "";
  const api = join(root, "apps/api");
  let clean = "";

  beforeAll(() => {
    clean = tree(root);
    tideline("init --dry-run", root);
  }, 60_000);

  it("writes nothing on a dry run", () => {
    expect(tree(root)).toBe(clean);
  });

  it("writes the glue, then changes nothing the second time", () => {
    expect(tideline("init", root)).toContain(
      "Found Django in apps/api, and a Next app in apps/web.",
    );
    const once = tree(root);
    for (const path of ["apps/api/config/tideline.py", "apps/web/lib/tideline/client.tsx"])
      expect(once).toContain(path);
    expect(tideline("init", root)).not.toMatch(/^\s+(wrote|added to) /m);
    expect(tree(root)).toBe(once);
  });

  it("syncs widgets once the hooks are filled", () => {
    // The guide's install commands, from the registries.
    if (published) for (const cmd of guideInstall("keel", published)) run(cmd, root);
    run("uv sync --frozen", api);
    run("uv run --no-sync ruff check config && uv run --no-sync ruff format --check config", api);

    if (!published) {
      // The package it prints to install, from this checkout.
      const wheels = mkdtempSync(join(tmpdir(), "tideline-init-wheel-"));
      run(`uv build --wheel --out-dir "${wheels}"`, join(repo, "adapters/django"));
      run(
        `uv pip install "${join(
          wheels,
          readdirSync(wheels).find((f) => f.endsWith(".whl"))!,
        )}"`,
        api,
      );
    }

    copyFileSync(join(fixtures("keel"), "tideline.py"), join(api, "config/tideline.py"));
    const settings = join(api, "config/settings/base.py");
    // Settings' ROWS and COMMANDS, from the example kind to widgets.
    let text = readFileSync(settings, "utf8");
    for (const [from, to] of [
      ['{"item": "config.tideline.item_rows"}', '{"widget": "config.tideline.widget_rows"}'],
      [
        '{"items.create": "config.tideline.create_item"}',
        '{"widgets.create": "config.tideline.create_widget", "widgets.delete": "config.tideline.delete_widget"}',
      ],
    ] as const) {
      expect(text).toContain(from);
      text = text.replace(from, to);
    }
    writeFileSync(settings, text);
    copyFileSync(join(fixtures("keel"), "test_tideline.py"), join(api, "tests/test_tideline.py"));
    // keel's conftest wants its built email templates; these tests send no mail.
    mkdirSync(join(root, "packages/emails/dist"), { recursive: true });
    writeFileSync(join(root, "packages/emails/dist/placeholder.html"), "");
    const db = new URL(postgresUrl);
    db.pathname = "/keel";
    // The tests call the URL the browser half was given, so a mount it misses fails here.
    const url = /TIDELINE_URL = "([^"]+)"/.exec(
      readFileSync(join(root, "apps/web/lib/tideline/client.tsx"), "utf8"),
    )?.[1];
    expect(url).toBe("/api/v1/tideline");
    const out = run(
      "uv run --no-sync pytest tests/test_tideline.py --no-cov -p no:cacheprovider",
      api,
      {
        DATABASE_URL: db.toString(),
        REDIS_URL: redisUrl,
        JOBS_REDIS_URL: redisUrl,
        TIDELINE_URL: url!,
      },
    );
    expect(out).toMatch(/2 passed/);
  });
});
