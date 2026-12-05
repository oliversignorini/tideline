// The full conformance suite over HTTP against the Laravel demo (`demo/`), built and run in
// Docker: PHP never runs on the host (ballast's rule). A fresh container is a fresh database.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, expect, it } from "vitest";

import {
  COMPACTION_CHECKS,
  PARTIAL_CHECKS,
  VISIBILITY_CHECKS,
  runConformance,
} from "@tideline/protocol/conformance";

const context = fileURLToPath(new URL(".", import.meta.url));
const image = "tideline-laravel-demo";
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

let container: string | undefined;
afterAll(() => {
  if (container) docker("rm", "-f", container);
});

async function serve() {
  docker("build", "-q", "-t", image, context);
  // --rm: a run killed before afterAll (a timeout, a restart) must not leave a dead container behind.
  // shortcut: an orphan still runs until Docker stops it; give it a lifetime if they pile up running.
  container = docker("run", "-d", "--rm", "-p", "127.0.0.1::8000", image);
  // "127.0.0.1:49153"
  const url = `http://${docker("port", container, "8000").split("\n")[0]}/api/tideline`;
  for (const deadline = Date.now() + 30_000; ;) {
    const up = await fetch(`${url}/pull?scope=a`).then(
      (r) => r.status === 401,
      () => false,
    );
    if (up) return url;
    expect(Date.now() < deadline, "the Laravel demo didn't start").toBe(true);
    await new Promise((r) => setTimeout(r, 300));
  }
}

it("passes the full conformance suite", { timeout: 600_000 }, async () => {
  // Per-row visibility (#48) and partial sync (#50) are not in this adapter yet: #91 and #102 drop these skips; the compacted log (#52), #127.
  const results = await runConformance(await serve(), {
    skip: [...VISIBILITY_CHECKS, ...PARTIAL_CHECKS, ...COMPACTION_CHECKS],
  });
  expect(results.filter((r) => !r.ok)).toEqual([]);
  // Every check ran: the list in packages/protocol/src/conformance.test.ts.
  expect(results).toHaveLength(15);
});
