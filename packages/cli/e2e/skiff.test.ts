// `tideline init` on a scratch copy of skiff (Next, Drizzle, Postgres): a dry run writes nothing,
// a second run changes nothing, and once the three hooks are filled (skiff-fixture/server.ts) the
// notes sync through the route it wrote, on the migration its schema line makes, from the browser
// half it wrote.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  fixtures,
  guideInstall,
  postgresUrl,
  published,
  run,
  tarballs,
  template,
  tideline,
  tree,
} from "./scratch.ts";

const source = await template("skiff", [postgresUrl]);
const skip = "skip" in source && source.skip;
if (skip) console.warn(`skiff: skipped (${skip})`);

describe.skipIf(Boolean(skip))("tideline init on skiff", { timeout: 15 * 60_000 }, () => {
  const app = "dir" in source ? source.dir : "";
  let clean = "";
  let once = "";

  beforeAll(() => {
    clean = tree(app);
    tideline("init --dry-run", app);
  }, 60_000);

  it("writes nothing on a dry run", () => {
    expect(tree(app)).toBe(clean);
  });

  it("writes the glue, then changes nothing the second time", () => {
    const first = tideline("init", app);
    expect(first).toContain("Found Drizzle on Next.");
    once = tree(app);
    expect(once).toContain("app/api/tideline/[...path]/route.ts");
    const second = tideline("init", app);
    expect(second).not.toMatch(/^\s+(wrote|added to) /m);
    expect(tree(app)).toBe(once);
  });

  it("syncs the notes once the hooks are filled", () => {
    if (published) for (const cmd of guideInstall("skiff", published)) run(cmd, app);
    else installFromCheckout(app);

    copyFileSync(join(fixtures("skiff"), "server.ts"), join(app, "lib/tideline/server.ts"));
    // The browser half's example kind and command, swapped for skiff's notes (its next step 3).
    const client = join(app, "lib/tideline/client.tsx");
    let text = readFileSync(client, "utf8");
    for (const [from, to] of [
      ["item: collection<Item>()", "note: collection<Item>()"],
      ['"items.create": (tx', '"notes.create": (tx'],
      ['tx.put("item"', 'tx.put("note"'],
    ] as const) {
      expect(text).toContain(from);
      text = text.replace(from, to);
    }
    writeFileSync(client, text);
    copyFileSync(
      join(fixtures("skiff"), "tideline.test.ts"),
      join(app, "test/db/tideline.test.ts"),
    );
    run("pnpm exec drizzle-kit generate --name tideline", app);
    expect(run("git status --porcelain drizzle", app)).toMatch(/tideline/);

    run("pnpm exec tsc --noEmit", app);
    const db = run(
      "pnpm exec vitest run --config vitest.db.config.ts test/db/tideline.test.ts",
      app,
      {
        TEST_ADMIN_DATABASE_URL: postgresUrl,
      },
    );
    expect(db).toMatch(/Tests\s+3 passed/);
  });
});

/** The packages init prints to install, packed from this checkout. */
function installFromCheckout(app: string) {
  const packs = tarballs([
    "packages/protocol",
    "packages/client",
    "packages/react",
    "adapters/drizzle",
  ]);
  const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  // The tarballs depend on each other by version: point those at the tarballs too.
  manifest.pnpm = {
    ...manifest.pnpm,
    overrides: Object.fromEntries(Object.entries(packs).map(([n, p]) => [n, `file:${p}`])),
  };
  writeFileSync(join(app, "package.json"), JSON.stringify(manifest, null, 2));
  // pnpm 10 and later read these settings from pnpm-workspace.yaml (skiff has none); JSON is YAML.
  // Skiff pins pnpm 9, which refuses a workspace file without `packages`, hence `.` and `-w`.
  writeFileSync(
    join(app, "pnpm-workspace.yaml"),
    JSON.stringify({ packages: ["."], ...manifest.pnpm }, null, 2),
  );
  // No build scripts: pnpm 11 and later refuse the unapproved ones (esbuild's, which it doesn't need).
  run(
    `pnpm add -w --ignore-scripts ${["@tideline/drizzle", "@tideline/client", "@tideline/react"].map((n) => `"${n}@file:${packs[n]}"`).join(" ")}`,
    app,
  );
}
