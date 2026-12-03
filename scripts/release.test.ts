import { describe, expect, it } from "vitest";
import { foldChangelog, needsChangeset, setPythonVersion, versionProblems } from "./release.ts";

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
        "demo/src/main.ts",
        "docs/protocol.md",
        "scripts/pack-check.ts",
      ]),
    ).toBe(false);
  });
});
