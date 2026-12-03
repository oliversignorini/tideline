// The tarball an app installs from the registry (#77's conventions): built dist, no sources or tests.
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";

const pkgDir = join(import.meta.dirname, "..");

test("packs the built dist with a publishable manifest", { timeout: 60_000 }, async () => {
  const dest = mkdtempSync(join(tmpdir(), "tideline-vue-pack-"));
  // no --json: an older pnpm on PATH (pnpm 9) lacks it for pack
  execSync(`pnpm pack --pack-destination "${dest}"`, { cwd: pkgDir, stdio: "ignore" });
  const [tarball] = readdirSync(dest);
  // relative paths: GNU tar reads "C:" in a Windows path as a remote host
  const tar = (...args: string[]) =>
    execFileSync("tar", [...args, tarball!], { cwd: dest, encoding: "utf8" });
  expect(tar("-tzf").trim().split(/\s+/).sort()).toEqual([
    "package/dist/index.d.ts",
    "package/dist/index.js",
    "package/package.json",
  ]);

  tar("-xzf");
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
