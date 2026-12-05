import { describe, expect, it } from "vitest";

import { installCommands, version } from "./scratch.ts";

const guide = (body: string) =>
  `# Guide\n\n## 1. Install the packages\n\n${body}\n## 2. Run init\n`;

describe("installCommands", () => {
  it("pins each package in the section's sh block and skips comments", () => {
    const md = guide(
      "```sh\n# at the repo root\nuv add tideline-django\npnpm add @tideline/client\n```\n",
    );
    expect(installCommands(md, "0.1.0")).toEqual([
      "uv add tideline-django==0.1.0",
      "pnpm add @tideline/client@0.1.0",
    ]);
  });

  it("throws when the section has no sh block", () => {
    expect(() => installCommands(guide("Nothing to run.\n"), "0.1.0")).toThrow(/no sh block/);
  });

  it("throws when the only sh block is in a later section", () => {
    const md = guide("Nothing to run.\n") + "\n```sh\npnpm add @tideline/client\n```\n";
    expect(() => installCommands(md, "0.1.0")).toThrow(/no sh block/);
  });
});

describe("version", () => {
  it("passes a release version through, and unset as unset", () => {
    expect(version("0.1.0")).toBe("0.1.0");
    expect(version("1.2.3-beta.1")).toBe("1.2.3-beta.1");
    expect(version(undefined)).toBeUndefined();
  });

  it("throws on anything else, so nothing but a version reaches the shell", () => {
    expect(() => version("0.1.0 && echo pwned")).toThrow(/not a version/);
    expect(() => version("latest")).toThrow(/not a version/);
  });
});
