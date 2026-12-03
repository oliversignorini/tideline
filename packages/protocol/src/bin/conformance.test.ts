import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("./conformance.ts", import.meta.url));
const run = (skip: string) =>
  spawnSync(process.execPath, [bin, "http://127.0.0.1:9/tideline"], {
    env: { ...process.env, TIDELINE_SKIP_CHECKS: skip },
    encoding: "utf8",
  });

describe("pnpm conformance", () => {
  it("exits 2 with a usage message on a mistyped TIDELINE_SKIP_CHECKS name", () => {
    const r = run(" revoked row , granted rows ,");
    expect(r.status).toBe(2);
    expect(r.stderr.trim()).toBe("no such checks to skip: granted rows");
  });
});
