// Many tabs in a real browser: two tabs of one origin, one syncing, both showing every change.
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { createDemoServer } from "@tideline/protocol/demo";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import type { Client } from "./index";

declare const client: Client;

const server = createDemoServer();
let vite: ViteDevServer;
let browser: Browser;
let origin: string;
const pageErrors: Error[] = [];
beforeEach(() => void (pageErrors.length = 0));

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
  // Chromium can take past the default 10 s to close when every package tests at once.
}, 60_000);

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

async function open(page: Page, requests: string[], search = "") {
  page.on("pageerror", (error) => pageErrors.push(error));
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/")) requests.push(r.url());
  });
  await page.goto(`${origin}/${search}`);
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

  // A command in the follower reaches the server through the leader, which pushes it unasked.
  await second.evaluate(() =>
    client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "from second" }),
  );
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

it("stays closed when closed in the middle of a takeover", async () => {
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  const secondRequests: string[] = [];
  const consoleErrors: string[] = [];
  await open(first, []);
  await first.waitForFunction(() => client.leading());
  await open(second, secondRequests);
  second.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));

  // Hold the follower's takeover at its last disk read (the outbox) until it is closed.
  await second.evaluate(() => {
    const real = IDBObjectStore.prototype.get;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    Object.assign(globalThis, { release, held: false });
    IDBObjectStore.prototype.get = function (key) {
      const request = real.call(this, key);
      if (this.name !== "outbox") return request;
      Object.assign(globalThis, { held: true });
      let handler: ((e: Event) => void) | null = null;
      Object.defineProperty(request, "onsuccess", {
        set: (h) => (handler = h),
        get: () => handler,
      });
      request.addEventListener("success", (e) => void gate.then(() => handler?.(e)));
      return request;
    };
  });
  await first.close();
  await second.waitForFunction(() => (globalThis as unknown as { held: boolean }).held);
  await second.evaluate(() => {
    client.close();
    (globalThis as unknown as { release: () => void }).release();
  });
  await second.waitForTimeout(500);

  expect(await second.evaluate(() => client.leading())).toBe(false);
  expect(secondRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);

it("keeps a follower's command when the leader's disk write fails", async () => {
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  await open(first, []);
  await first.waitForFunction(() => client.leading());
  await open(second, []);

  // The leader's next outbox write fails; the command stays in its memory and is pushed.
  await first.evaluate(() => {
    const real = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name !== "outbox") return real.apply(this, args);
      IDBObjectStore.prototype.put = real;
      throw new Error("disk full");
    };
  });
  // Not on disk, so not durable: the follower's run rejects, as the leader's own would.
  const ran = await second.evaluate(() =>
    client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "disk full" }).then(
      () => "resolved",
      (e: Error) => e.message,
    ),
  );
  expect(ran).toContain("disk full");
  await second.evaluate(() => client.sync());
  await Promise.all([shows(first, "disk full"), shows(second, "disk full")]);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);

it("leads again after a failed start, so a lone tab still syncs", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  // The sync loop's first cursor read fails once.
  await page.addInitScript(() => {
    const real = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      if (this.name === "meta" && String(key).startsWith("cursor:")) {
        IDBObjectStore.prototype.get = real;
        throw new Error("disk hiccup");
      }
      return real.call(this, key);
    };
  });
  await open(page, []);
  await elsewhere(crypto.randomUUID(), "lone tab");
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          await client.sync().catch(() => {});
          return client.store
            .collection("note")
            .all()
            .some((n) => n.data.title === "lone tab" && n.version > 0);
        }),
      { timeout: 10_000 },
    )
    .toBe(true);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);

it("gives every tab the sync status, and tells it of each outbox change", async () => {
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  await open(first, []);
  await first.waitForFunction(() => client.leading());
  await open(second, []);
  await second.evaluate(() => {
    const heard: number[] = [];
    Object.assign(globalThis, { heard });
    client.subscribe(() => heard.push(client.status().pending));
  });
  const heard = () => second.evaluate(() => (globalThis as unknown as { heard: number[] }).heard);

  // The leader's failed round shows in the follower.
  await first.route("**/api/**", (route) => route.abort());
  await second.evaluate(() => client.sync());
  await second.waitForFunction(() => client.status().error !== undefined);
  await first.unroute("**/api/**");

  // Offline, so no sync round touches the outbox: only the paths under test do.
  await context.setOffline(true);
  await second.waitForFunction(() => !client.status().online);

  // The follower's own command counts at once.
  expect(
    await second.evaluate(() => {
      void client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "own" });
      return client.status().pending;
    }),
  ).toBe(1);
  expect(await heard()).toContain(1);

  // The leader's command reaches it in the leader's "outbox" message.
  await first.evaluate(() =>
    client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "leader's" }),
  );
  await second.waitForFunction(() => client.status().pending === 2);
  expect(await heard()).toContain(2);

  // The leader's last command reaches only its disk; the follower learns of it on takeover.
  await first.evaluate(async () => {
    BroadcastChannel.prototype.postMessage = () => {};
    await client.commands.run("a", "notes.create", { id: crypto.randomUUID(), title: "unsaid" });
  });
  expect(await second.evaluate(() => client.status().pending)).toBe(2);
  await first.close();
  await second.waitForFunction(() => client.leading());
  await second.waitForFunction(() => client.status().pending === 3);
  expect(await heard()).toContain(3);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);

it("fetches through the leader what a follower reads on demand, and shows it in both", async () => {
  const id = crypto.randomUUID();
  await elsewhere(id, "fetched for the follower");
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  const secondRequests: string[] = [];
  await open(first, [], "?on_demand");
  await first.waitForFunction(() => client.leading());
  await open(second, secondRequests, "?on_demand");
  const loaded = (page: Page) =>
    page.waitForFunction((id) => {
      const read = client.store.collection("note").read({ id });
      return read.loaded && read.rows[0]?.data.title === "fetched for the follower";
    }, id);
  await loaded(second);
  await loaded(first);
  expect(secondRequests).toEqual([]);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);

it("tells a follower when the leader has pulled a reloading kind again", async () => {
  await elsewhere(crypto.randomUUID(), "before the reload");
  const context = await browser.newContext();
  const old = await context.newPage();
  await open(old, [], "?note_hash=1");
  await shows(old, "before the reload");
  await old.close();

  // The new hash's pull of note waits until the follower has opened and seen it reloading.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await context.route(/kinds=note/, async (route) => {
    await held;
    await route.continue();
  });
  const [first, second] = [await context.newPage(), await context.newPage()];
  await open(first, [], "?note_hash=2");
  await first.waitForFunction(() => client.leading());
  await open(second, [], "?note_hash=2");
  const loaded = (page: Page) => page.evaluate(() => client.store.collection("note").read().loaded);
  expect(await loaded(second)).toBe(false);
  release();
  await shows(first, "before the reload");
  await second.waitForFunction(() => client.store.collection("note").read().loaded);
  await shows(second, "before the reload");
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);

it("shows a tab opened after the leader's 426 the protocol mismatch", async () => {
  const context = await browser.newContext();
  const first = await context.newPage();
  await first.route("**/api/**", (route) =>
    route.fulfill({
      status: 426,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "protocol_mismatch", message: "update the app", supported: [2] },
      }),
    }),
  );
  await open(first, []);
  await first.waitForFunction(() => client.leading());
  await first.waitForFunction(() => client.status().protocolMismatch !== undefined);

  // No round runs again after a 426, so only the leader's answer to the new tab can tell it.
  const second = await context.newPage();
  await open(second, []);
  await second.waitForFunction(() => client.status().protocolMismatch?.supported[0] === 2);
  expect(pageErrors).toEqual([]);
  await context.close();
}, 60_000);
