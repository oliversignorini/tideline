import { describe, expect, it } from "vitest";

import { releaseNotes } from "./release-notes.ts";

const changelog = `# Changelog

Every package ships at one version.

## 0.2.0

### @tideline/protocol

#### Minor Changes

- abc1234: Windows on pull.

## 0.1.0

### @tideline/client

- First published release.
`;

describe("releaseNotes", () => {
  it("returns the entry for the tag's version, without its heading or the next entry", () => {
    expect(releaseNotes(changelog, "v0.2.0", "0.2.0")).toBe(
      "### @tideline/protocol\n\n#### Minor Changes\n\n- abc1234: Windows on pull.",
    );
  });

  it("reads the last entry to the end of the file", () => {
    expect(releaseNotes(changelog, "v0.1.0", "0.1.0")).toBe(
      "### @tideline/client\n\n- First published release.",
    );
  });

  it("refuses a tag that is not the packages' version", () => {
    expect(() => releaseNotes(changelog, "v0.2.1", "0.2.0")).toThrow(
      "tag v0.2.1 is not the packages' version 0.2.0",
    );
  });

  it("refuses a version with no changelog entry", () => {
    expect(() => releaseNotes(changelog, "v0.3.0", "0.3.0")).toThrow(
      "CHANGELOG.md has no entry for 0.3.0",
    );
  });

  it("does not take 0.1.0 for 0.1.0-beta.1 or 10.1.0", () => {
    const log = "## 10.1.0\n\nten\n\n## 0.1.0-beta.1\n\nbeta\n";
    expect(() => releaseNotes(log, "v0.1.0", "0.1.0")).toThrow("no entry for 0.1.0");
  });
});
