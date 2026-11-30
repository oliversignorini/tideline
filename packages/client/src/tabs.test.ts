// Many tabs in a real browser: two tabs of one origin, one syncing, both showing every change.
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { createDemoServer } from "@tideline/protocol/demo";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

import type { Client } from "./index";

declare const client: Client;

const server = createDemoServer();
let vite: ViteDevServer;
let browser: Browser;
let origin: string;
const pageErrors: Error[] = [];

beforeAll(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("./tab-fixture", import.meta.url)),
    logLevel: "silent",
    server: { port: 0, host: "127.0.0.1" },
    plugins: [
      {
        name: "reference-server",
        // The notes demo under /api, same origin as the page.
        configureServer({ middlewares }) {
          middlewares.use("/api", async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const body = chunks.length ? Buffer.concat(chunks) : undefined;
            const response = await server.handle(
              new Request(`http://tideline.test${req.url}`, {
                method: req.method,
                headers: req.headers as Record<string, string>,
                body,
              }),
            );
            response.headers.forEach((value, key) => res.setHeader(key, value));
            res.writeHead(response.status);
            res.end(Buffer.from(await response.arrayBuffer()));
          });
        },
      },
    ],
  });
  await vite.listen();
  origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
  // Playwright's own Chromium, downloaded by `pnpm bootstrap`.
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

/** Pushes straight to the server as ann: another device's write. */
async function elsewhere(id: string, title: string) {
  const res = await server.handle(
    new Request("http://tideline.test/push", {
      method: "POST",
      headers: { authorization: "Bearer ann", "content-type": "application/json" },
      body: JSON.stringify({
        scope: "a",
        commands: [{ id: crypto.randomUUID(), name: "notes.create", args: { id, title } }],
      }),
    }),
  );
  const { results } = (await res.json()) as { results: { status: string }[] };
  expect(results[0]!.status).toBe("accepted");
}

async function open(page: Page, requests: string[]) {
  page.on("pageerror", (error) => pageErrors.push(error));
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/")) requests.push(r.url());
  });
  await page.goto(origin);
  await page.waitForFunction(() => "client" in globalThis);
}

/** Waits until the tab shows a note with this title, synced (version above 0). */
const shows = (page: Page, title: string) =>
  page.waitForFunction(
    (title) =>
      client.store
        .collection("note")
        .all()
        .some((n) => n.data.title === title && n.version > 0),
    title,
  );

it("syncs from one tab, shows every change in both, and hands over when it closes", async () => {
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  const firstRequests: string[] = [];
  const secondRequests: string[] = [];
  await open(first, firstRequests);
  await first.waitForFunction(() => client.leading());
  await open(second, secondRequests);
  expect(await second.evaluate(() => client.leading())).toBe(false);

  // A command in the follower reaches the server through the leader.
  await second.evaluate(() =>
    client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "from second" }),
  );
  await second.evaluate(() => client.sync());
  await Promise.all([shows(first, "from second"), shows(second, "from second")]);

  // Another device's change reaches both tabs.
  await elsewhere(crypto.randomUUID(), "from elsewhere");
  await second.evaluate(() => client.sync());
  await Promise.all([shows(first, "from elsewhere"), shows(second, "from elsewhere")]);

  expect(firstRequests.length).toBeGreaterThan(0);
  expect(secondRequests).toEqual([]);

  // The leader closes: the follower takes over.
  await first.close();
  await second.waitForFunction(() => client.leading());
  await elsewhere(crypto.randomUUID(), "after handover");
  await second.evaluate(() => client.sync());
  await shows(second, "after handover");
  expect(secondRequests.length).toBeGreaterThan(0);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);

it("loses no command when the leader closes before its followers hear of it", async () => {
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  await open(first, []);
  await first.waitForFunction(() => client.leading());
  await open(second, []);

  // Offline, so the leader's command stays in its outbox; it closes in the same tick,
  // before its message to the follower goes out.
  await first.route("**/api/**", (route) => route.abort());
  await first.evaluate(() => {
    void client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "last word" });
    client.close();
  });
  // The follower's own command, sent while nobody leads.
  await second.evaluate(() =>
    client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "in between" }),
  );

  await second.waitForFunction(() => client.leading());
  await second.evaluate(() => client.sync());
  await Promise.all([shows(second, "last word"), shows(second, "in between")]);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);
