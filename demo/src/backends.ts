// The backends the demo's browser test runs against: the reference server and each adapter's
// demo project, each on a fresh database and a free port.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { serveNextDemo } from "@tideline/drizzle-demo/serve";
import { createDemoServer } from "@tideline/protocol/demo";

export interface Backend {
  /** The adapter's tideline base URL. */
  url: string;
  close(): Promise<void>;
}

const djangoDir = fileURLToPath(new URL("../../adapters/django", import.meta.url));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** `uv run` starts python as a child: stop the whole tree. */
function killTree(child: ChildProcess) {
  if (child.pid && process.platform === "win32")
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else if (child.pid)
    // Already gone (ESRCH) is fine.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // ESRCH
    }
}

/** The Django demo under uvicorn, as `adapters/django/tests/test_conformance.py` serves it. */
async function django(): Promise<Backend> {
  const dir = mkdtempSync(join(tmpdir(), "tideline-django-"));
  const env: NodeJS.ProcessEnv = { ...process.env, TIDELINE_DEMO_DB: join(dir, "demo.sqlite3") };
  delete env.TIDELINE_REDIS_URL;
  const uv = (...args: string[]) => ["run", "--frozen", "--directory", djangoDir, ...args];
  let server: ChildProcess | undefined;
  const close = async () => {
    if (server) killTree(server);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    const migrate = spawnSync("uv", uv("python", "manage.py", "migrate"), {
      env,
      encoding: "utf8",
    });
    if (migrate.status !== 0) throw new Error(`migrate failed: ${migrate.error ?? migrate.stderr}`);
    const port = await freePort();
    server = spawn(
      "uv",
      uv("python", "-m", "uvicorn", "demo.asgi:application", "--port", String(port)),
      { env, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "inherit"] },
    );
    const url = `http://127.0.0.1:${port}/tideline`;
    const deadline = Date.now() + 60_000;
    // 400 means the tideline mount serves: Django checks the query before the user.
    for (let up = false; !up;) {
      if (server.exitCode !== null) throw new Error("uvicorn exited");
      if (Date.now() > deadline) throw new Error("uvicorn didn't start");
      up = await fetch(`${url}/pull`).then(
        (r) => r.status === 400,
        () => false,
      );
      if (!up) await new Promise((r) => setTimeout(r, 300));
    }
    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export const backends: Record<string, () => Promise<Backend>> = {
  reference: () => createDemoServer().listen(0),
  django,
  next: serveNextDemo,
};
