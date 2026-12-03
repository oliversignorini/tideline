// The tarball an app installs from the registry (#77's conventions): built dist, no sources or tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";

const pkgDir = join(import.meta.dirname, "..");

test("packs the built dist with a publishable manifest", { timeout: 60_000 }, async () => {
  const dest = mkdtempSync(join(tmpdir(), "tideline-vue-pack-"));
  const out = execFileSync("pnpm", ["pack", "--json", "--pack-destination", dest], {
    cwd: pkgDir,
    encoding: "utf8",
    shell: true,
  });
  const packed = JSON.parse(out.slice(out.indexOf("{"))) as {
    filename: string;
    files: { path: string }[];
  };
  expect(packed.files.map((f) => f.path).sort()).toEqual([
    "dist/index.d.ts",
    "dist/index.js",
    "package.json",
  ]);

  execFileSync("tar", ["-xzf", packed.filename, "-C", dest, "package/package.json"]);
  const manifest = JSON.parse(readFileSync(join(dest, "package", "package.json"), "utf8"));
  expect(manifest.private).toBeUndefined();
  expect(manifest.exports).toEqual({
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
  });
  expect(manifest.peerDependencies).toEqual({ vue: "^3.5.0" });
  for (const range of Object.values<string>(manifest.dependencies)) {
    expect(range).not.toMatch(/^workspace:/);
  }
  for (const key of ["license", "repository", "description", "engines"]) {
    expect(manifest).toHaveProperty(key);
  }
  expect(manifest.sideEffects).toBe(false);

  const built = await import(pathToFileURL(join(pkgDir, "dist", "index.js")).href);
  expect(typeof built.createTideline).toBe("function");
});
