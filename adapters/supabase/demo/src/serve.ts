// This Next demo under `next dev` (its real route file) against a Supabase stack. Used by the conformance test.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import type { DemoEnv } from "./demo.ts";

const demoDir = fileURLToPath(new URL("..", import.meta.url));
const nextBin = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** Starts the demo; `url` is its tideline base URL. */
export async function serveNextDemo(supabase: DemoEnv) {
  const port = await freePort();
  const next = spawn(process.execPath, [nextBin, "dev", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: demoDir,
    env: {
      ...process.env,
      SUPABASE_URL: supabase.url,
      SUPABASE_ANON_KEY: supabase.anonKey,
      SUPABASE_SERVICE_ROLE_KEY: supabase.serviceRoleKey,
    },
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  const close = async () => {
    // next dev runs workers: stop the whole tree.
    if (next.pid && process.platform === "win32")
      spawnSync("taskkill", ["/PID", String(next.pid), "/T", "/F"]);
    else if (next.pid)
      // Already gone (ESRCH) is fine.
      try {
        process.kill(-next.pid, "SIGKILL");
      } catch {
        // ESRCH
      }
  };
  const url = `http://127.0.0.1:${port}/api/tideline`;
  // Under the test's timeout, so close() runs before vitest gives up.
  const deadline = Date.now() + 150_000;
  try {
    for (let up = false; !up;) {
      if (next.exitCode !== null) throw new Error("next dev exited");
      if (Date.now() > deadline) throw new Error("next dev didn't start");
      up = await fetch(`${url}/pull`).then(
        (r) => r.status === 401,
        () => false,
      );
      if (!up) await new Promise((r) => setTimeout(r, 500));
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { url, close };
}
