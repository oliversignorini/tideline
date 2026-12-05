import { describe, expect, it } from "vitest";

import { installCommands } from "./scratch.ts";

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
