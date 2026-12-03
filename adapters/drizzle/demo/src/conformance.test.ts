// The full conformance suite over HTTP against this Next demo (`next dev`, its real
// route file and node-postgres), on Postgres: PGlite served on the Postgres wire protocol.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, expect, it } from "vitest";

import { runConformance } from "@tideline/protocol/conformance";

import * as schema from "./schema.ts";

const demoDir = fileURLToPath(new URL("..", import.meta.url));
const nextBin = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

let pg: PGLiteSocketServer | undefined;
let next: ChildProcess | undefined;
afterAll(async () => {
  // next dev runs workers: stop the whole tree.
  if (next?.pid && process.platform === "win32")
    spawnSync("taskkill", ["/PID", String(next.pid), "/T", "/F"]);
  else if (next?.pid) process.kill(-next.pid, "SIGKILL");
  await pg?.stop();
});

it("passes the full conformance suite", { timeout: 240_000 }, async () => {
  const pglite = new PGlite();
  const db = drizzle(pglite, { schema });
  for (const s of await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema)))
    await db.execute(s);
  const pgPort = await freePort();
  pg = new PGLiteSocketServer({ db: pglite, port: pgPort, host: "127.0.0.1", maxConnections: 20 });
  await pg.start();

  const port = await freePort();
  next = spawn(process.execPath, [nextBin, "dev", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: demoDir,
    env: { ...process.env, DATABASE_URL: `postgres://postgres@127.0.0.1:${pgPort}/postgres` },
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}/api/tideline`;
  for (let up = false; !up;) {
    up = await fetch(`${base}/pull`).then(
      (r) => r.status === 401,
      () => false,
    );
    if (!up) await new Promise((r) => setTimeout(r, 500));
  }

  const results = await runConformance(base);
  expect(results.filter((r) => !r.ok)).toEqual([]);
  // Every check ran: the list in packages/protocol/src/conformance.test.ts.
  expect(results).toHaveLength(13);
});
