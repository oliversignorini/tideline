import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { vendor } from "./vendor.ts";

const fresh = () => mkdtempSync(join(tmpdir(), "tideline-vendor-"));
const files = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();

describe("vendor", () => {
  it("copies a package's sources without its tests, fixtures or scripts", () => {
    const root = fresh();
    vendor(root, ["client"], "abc123");
    const copied = files(join(root, "client"));
    expect(copied).toContain("sync.ts");
    expect(copied).toContain("index.ts");
    expect(copied.some((f) => f.includes(".test."))).toBe(false);
    expect(copied.some((f) => f.startsWith("tab-fixture"))).toBe(false);
    expect(copied.some((f) => f.startsWith("test-fixture"))).toBe(false);

    vendor(root, ["protocol"], "abc123");
    const protocol = files(join(root, "protocol"));
    expect(protocol).toContain("protocol.schema.json");
    expect(protocol.some((f) => f.startsWith("bin"))).toBe(false);
  });

  it("records the commit it copied", () => {
    const root = fresh();
    vendor(root, ["react"], "abc123");
    expect(readFileSync(join(root, "react", "VENDORED.md"), "utf8")).toContain("abc123");
  });

  it("copies the Django adapter as an importable package, migrations included", () => {
    const root = fresh();
    vendor(root, ["django"], "abc123");
    const copied = files(join(root, "tideline_django"));
    expect(copied).toContain("api.py");
    expect(copied).toContain(join("migrations", "0001_initial.py"));
    expect(copied.some((f) => f.includes("__pycache__"))).toBe(false);
  });

  it("replaces an earlier copy, so a file tideline dropped goes too", () => {
    const root = fresh();
    vendor(root, ["drizzle"], "old");
    writeFileSync(join(root, "drizzle", "gone.ts"), "");
    vendor(root, ["drizzle"], "new");
    expect(existsSync(join(root, "drizzle", "gone.ts"))).toBe(false);
    expect(readFileSync(join(root, "drizzle", "VENDORED.md"), "utf8")).toContain("new");
  });

  it("refuses to replace a folder it did not write", () => {
    const root = fresh();
    mkdirSync(join(root, "client"));
    writeFileSync(join(root, "client", "mine.ts"), "");
    expect(() => vendor(root, ["client"], "abc123")).toThrow(/not a tideline copy/);
    expect(existsSync(join(root, "client", "mine.ts"))).toBe(true);
  });

  it("refuses an unknown package", () => {
    expect(() => vendor(fresh(), ["svelte"], "abc123")).toThrow(/unknown package/);
    for (const name of ["constructor", "__proto__", "toString"])
      expect(() => vendor(fresh(), [name], "abc123")).toThrow(/unknown package/);
  });

  it("checks every package before it replaces any", () => {
    const root = fresh();
    vendor(root, ["client"], "old");
    expect(() => vendor(root, ["client", "svelte"], "new")).toThrow(/unknown package/);
    mkdirSync(join(root, "react"));
    writeFileSync(join(root, "react", "mine.ts"), "");
    expect(() => vendor(root, ["client", "react"], "new")).toThrow(/not a tideline copy/);
    expect(readFileSync(join(root, "client", "VENDORED.md"), "utf8")).toContain("old");
  });
});
