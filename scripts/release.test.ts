import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  changedFiles,
  foldChangelog,
  needsChangeset,
  setPythonVersion,
  splitTo,
  versionProblems,
} from "./release.ts";

const pyproject = `[project]\nname = "tideline-django"\nversion = "0.0.0"\n\n[tool.ruff]\ntarget-version = "py312"\n`;
const lock = `[[package]]\nname = "django"\nversion = "6.1.3"\n\n[[package]]\nname = "tideline-django"\nversion = "0.0.0"\nsource = { editable = "." }\n`;

describe("setPythonVersion", () => {
  it("writes the version into pyproject and the tideline-django lock entry only", () => {
    const out = setPythonVersion({ pyproject, lock }, "0.2.0");
    expect(out.pyproject).toContain('version = "0.2.0"');
    expect(out.pyproject).toContain('target-version = "py312"');
    expect(out.lock).toContain('name = "django"\nversion = "6.1.3"');
    expect(out.lock).toContain('name = "tideline-django"\nversion = "0.2.0"');
  });
});

describe("versionProblems", () => {
  const same = { js: { "@tideline/client": "0.2.0", "@tideline/react": "0.2.0" }, pyproject, lock };
  it("passes when every package carries one version", () => {
    expect(versionProblems({ ...same, ...setPythonVersion({ pyproject, lock }, "0.2.0") })).toEqual(
      [],
    );
  });
  it("fails when one JS package is edited by hand", () => {
    const js = { ...same.js, "@tideline/react": "0.2.1" };
    const py = setPythonVersion({ pyproject, lock }, "0.2.0");
    expect(versionProblems({ js, ...py }).join("\n")).toMatch(/@tideline\/react is 0\.2\.1/);
  });
  it("fails when the Python version differs", () => {
    expect(versionProblems(same).join("\n")).toMatch(/tideline-django is 0\.0\.0/);
  });
  it("fails when uv.lock lags pyproject", () => {
    const py = { pyproject: setPythonVersion({ pyproject, lock }, "0.2.0").pyproject, lock };
    expect(versionProblems({ js: same.js, ...py }).join("\n")).toMatch(/uv\.lock/);
  });
});

describe("foldChangelog", () => {
  const root = "# Changelog\n\nIntro.\n\n## 0.1.0\n\n### @tideline/client\n\n- First.\n";
  it("puts the new version on top, one section per package, headings one level down", () => {
    const out = foldChangelog(root, "0.2.0", [
      ["@tideline/client", "# @tideline/client\n\n## 0.2.0\n\n### Patch Changes\n\n- abc: Fix.\n"],
      ["@tideline/react", "# @tideline/react\n\n## 0.2.0\n"],
    ]);
    expect(out).toBe(
      "# Changelog\n\nIntro.\n\n## 0.2.0\n\n### @tideline/client\n\n#### Patch Changes\n\n- abc: Fix.\n\n## 0.1.0\n\n### @tideline/client\n\n- First.\n",
    );
  });
});

describe("foldChangelog on the first release", () => {
  it("adds the first version under the intro", () => {
    const out = foldChangelog("# Changelog\n\nIntro.\n", "0.1.0", [
      ["@tideline/protocol", "# @tideline/protocol\n\n## 0.1.0\n\n### Minor Changes\n\n- First.\n"],
    ]);
    expect(out).toBe(
      "# Changelog\n\nIntro.\n\n## 0.1.0\n\n### @tideline/protocol\n\n#### Minor Changes\n\n- First.\n",
    );
  });
});

describe("needsChangeset", () => {
  it("asks for one when package source changes", () => {
    expect(needsChangeset(["packages/client/src/client.ts"])).toBe(true);
    expect(needsChangeset(["adapters/django/src/tideline_django/views.py"])).toBe(true);
    expect(needsChangeset(["adapters/drizzle/package.json"])).toBe(true);
    expect(needsChangeset(["adapters/laravel/src/Tideline.php"])).toBe(true);
    expect(needsChangeset(["adapters/laravel/composer.json"])).toBe(true);
  });
  it("is satisfied by a changeset in the same change", () => {
    expect(needsChangeset(["packages/client/src/client.ts", ".changeset/odd-fox.md"])).toBe(false);
  });
  it("exempts docs, tests, demos and files outside the packages", () => {
    expect(
      needsChangeset([
        "packages/protocol/README.md",
        "packages/client/src/store.test.ts",
        "packages/client/src/test-fixture/drivers.ts",
        "adapters/django/tests/test_push.py",
        "adapters/django/demo/models.py",
        "adapters/drizzle/demo/src/demo.ts",
        "adapters/laravel/tests/PushTest.php",
        "adapters/laravel/demo/app/Notes.php",
        "demo/src/main.ts",
        "docs/protocol.md",
        "scripts/pack-check.ts",
      ]),
    ).toBe(false);
  });
});

describe("changedFiles", () => {
  it("counts both paths of a rename, so moving code out of a package still needs a changeset", () => {
    const files = changedFiles("R100\tpackages/client/src/store.ts\tdocs/store.ts\n");
    expect(files).toEqual(["packages/client/src/store.ts", "docs/store.ts"]);
    expect(needsChangeset(files)).toBe(true);
  });
  it("counts a changeset only when this branch adds it", () => {
    const diff = (status: string) =>
      changedFiles(`M\tpackages/client/src/client.ts\n${status}\t.changeset/odd-fox.md\n`);
    expect(needsChangeset(diff("A"))).toBe(false);
    expect(needsChangeset(diff("M"))).toBe(true);
    expect(needsChangeset(diff("D"))).toBe(true);
  });
});

// The real command on a scratch copy of the repo's manifests: `pnpm changeset version`, then `check`.
describe("pnpm changeset version", () => {
  const repo = resolve(import.meta.dirname, "..");
  const COPY =
    /(^|\/)package\.json$|^(pnpm-workspace\.yaml|CHANGELOG\.md|\.changeset\/config\.json|scripts\/release\.ts|adapters\/django\/(pyproject\.toml|uv\.lock))$/;

  it("moves every package and tideline-django to one version, and check catches a hand edit", () => {
    const dir = mkdtempSync(join(tmpdir(), "tideline-release-"));
    try {
      const tracked = execFileSync("git", ["ls-files"], { cwd: repo, encoding: "utf8" });
      for (const file of tracked.split("\n").filter((f) => COPY.test(f))) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        copyFileSync(join(repo, file), join(dir, file));
      }
      symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "junction");
      const run = (...args: string[]) =>
        execFileSync(process.execPath, [join(dir, "scripts/release.ts"), ...args], {
          cwd: dir,
          encoding: "utf8",
          stdio: "pipe",
        });
      const read = (path: string) => readFileSync(join(dir, path), "utf8");
      const PACKAGES = ["protocol", "client", "react", "vue", "cli"]
        .map((p) => `packages/${p}`)
        .concat(["adapters/drizzle", "adapters/supabase", "adapters/laravel"]);
      const versions = () =>
        PACKAGES.map((p) => (JSON.parse(read(`${p}/package.json`)) as { version: string }).version);
      const [before] = versions();
      writeFileSync(
        join(dir, ".changeset/test-change.md"),
        '---\n"@tideline/client": minor\n---\n\nA test change.\n',
      );

      run("changeset", "version");

      const [next] = versions();
      expect(next).not.toBe(before);
      expect(versions()).toEqual(PACKAGES.map(() => next));
      expect(read("adapters/django/pyproject.toml")).toContain(`version = "${next}"`);
      expect(read("adapters/django/uv.lock")).toContain(`name = "tideline-django"`);
      const changelog = read("CHANGELOG.md");
      expect(changelog).toContain(`## ${next}\n\n### @tideline/`);
      expect(changelog).toContain("### @tideline/client\n\n#### Minor Changes\n\n- A test change.");
      expect(changelog).toContain("A test change.");
      expect(existsSync(join(dir, "packages/client/CHANGELOG.md"))).toBe(false);
      run("check"); // throws on a mismatch, uv.lock included

      const react = "packages/react/package.json";
      writeFileSync(
        join(dir, react),
        read(react).replace(`"version": "${next}"`, '"version": "9.9.9"'),
      );
      expect(() => run("check")).toThrow(/@tideline\/react is 9\.9\.9/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// Packagist reads a git repo: the release pushes adapters/laravel, alone at the root, to a split repo.
describe("splitTo", () => {
  it("pushes the prefix's history to the remote's main and tags it; a dry run pushes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "tideline-split-"));
    try {
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
      const mono = join(dir, "mono");
      const remote = join(dir, "split.git");
      mkdirSync(join(mono, "adapters/laravel/src"), { recursive: true });
      git(dir, "init", "-q", "--bare", remote);
      git(mono, "init", "-q");
      git(mono, "config", "user.email", "test@example.com");
      git(mono, "config", "user.name", "test");
      writeFileSync(join(mono, "README.md"), "mono\n");
      writeFileSync(join(mono, "adapters/laravel/composer.json"), "{}\n");
      writeFileSync(join(mono, "adapters/laravel/src/Tideline.php"), "<?php\n");
      git(mono, "add", ".");
      git(mono, "commit", "-q", "-m", "first");

      splitTo(mono, "adapters/laravel", remote, "v0.2.0", true);
      expect(git(remote, "tag")).toBe("");

      splitTo(mono, "adapters/laravel", remote, "v0.2.0", false);
      expect(git(remote, "ls-tree", "-r", "--name-only", "v0.2.0").split("\n")).toEqual([
        "composer.json",
        "src/Tideline.php",
      ]);
      expect(git(remote, "rev-parse", "main")).toBe(git(remote, "rev-parse", "v0.2.0^{commit}"));

      // The next release fast-forwards the split's main.
      writeFileSync(join(mono, "adapters/laravel/src/Tideline.php"), "<?php // 2\n");
      git(mono, "commit", "-q", "-am", "second");
      splitTo(mono, "adapters/laravel", remote, "v0.2.1", false);
      expect(git(remote, "rev-list", "--count", "main")).toBe("2");
      expect(git(remote, "tag").split("\n")).toEqual(["v0.2.0", "v0.2.1"]);

      // A dry run at a version already released (the package's version between releases) passes.
      writeFileSync(join(mono, "adapters/laravel/src/Tideline.php"), "<?php // 3\n");
      git(mono, "commit", "-q", "-am", "third");
      splitTo(mono, "adapters/laravel", remote, "v0.2.1", true);
      expect(git(remote, "rev-list", "--count", "main")).toBe("2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
