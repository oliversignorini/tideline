// The demo in two browsers on each backend (the reference server, the Django demo, the Next demo),
// as its React page and as its Vue twin: each window sees the other's edits live, and edits made
// offline arrive once the browser reconnects.
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { backends, type Backend } from "./backends.ts";

describe.each(Object.entries(backends))("on %s", (name, start) => {
  let backend: Backend;
  let vite: ViteDevServer;
  let browser: Browser;
  let origin: string;
  const pageErrors: Error[] = [];
  beforeEach(() => void (pageErrors.length = 0));

  beforeAll(async () => {
    backend = await start();
    process.env.TIDELINE_URL = backend.url;
    vite = await createServer({
      configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
      logLevel: "silent",
      server: { port: 0, host: "127.0.0.1" },
    });
    await vite.listen();
    origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
    // Playwright's own Chromium, downloaded by `pnpm bootstrap`.
    browser = await chromium.launch();
  }, 180_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
    await backend?.close();
    // Closing a browser that holds eight windows outlasts the default 10 s when every package tests at once.
  }, 60_000);

  // Both pages share the backend's notes, so each titles its own with its name.
  describe.each([
    ["React", "/"],
    ["Vue", "/vue.html"],
  ])("as the %s page", (ui, path) => {
    /** A separate browser profile: its own IndexedDB, so its own syncing tab. */
    async function openWindow() {
      const context = await browser.newContext();
      const page = await context.newPage();
      page.on("pageerror", (error) => pageErrors.push(error));
      await page.goto(origin + path);
      await page.getByRole("status").getByText("online").waitFor();
      return { context, page };
    }

    async function add(page: Page, title: string) {
      await page.getByLabel("New note").fill(`${ui} ${title}`);
      await page.getByRole("button", { name: "Add" }).click();
    }

    const note = (page: Page, title: string) =>
      page.getByRole("textbox", { name: `Note: ${ui} ${title}` });

    it("shows each window's edits in the other, offline edits after reconnecting", async () => {
      const one = await openWindow();
      const two = await openWindow();

      await add(one.page, "from one");
      await note(two.page, "from one").waitFor();
      await add(two.page, "from two");
      await note(one.page, "from two").waitFor();

      await one.context.setOffline(true);
      await one.page.getByRole("status").getByText("offline").waitFor();
      await add(one.page, "made offline");
      const renamed = note(one.page, "from two");
      await renamed.fill(`${ui} renamed offline`);
      await renamed.press("Enter");
      // Shown at once where it was made, waiting to be sent.
      await note(one.page, "made offline").waitFor();
      await one.page.getByRole("status").getByText("2 waiting").waitFor();
      expect(await note(two.page, "made offline").count()).toBe(0);

      await one.context.setOffline(false);
      await note(two.page, "made offline").waitFor();
      await note(two.page, "renamed offline").waitFor();
      await one.page.getByRole("status").getByText("0 waiting").waitFor();
      expect(pageErrors).toEqual([]);
    }, 60_000);

    it("syncs two tabs of one profile, offline edits from both after reconnecting", async () => {
      // The M2 checkpoint: one browser, two tabs of the demo. They share a local copy, so one syncs.
      const { context, page: first } = await openWindow();
      const second = await context.newPage();
      second.on("pageerror", (error) => pageErrors.push(error));
      await second.goto(origin + path);
      await second.getByRole("status").getByText("online").waitFor();

      await context.setOffline(true);
      await second.getByRole("status").getByText("offline").waitFor();
      await add(first, "offline in first");
      await add(second, "offline in second");
      // Each tab shows the other's edit at once, both waiting to be sent.
      for (const page of [first, second]) {
        await note(page, "offline in first").waitFor();
        await note(page, "offline in second").waitFor();
        await page.getByRole("status").getByText("2 waiting").waitFor();
      }

      await context.setOffline(false);
      for (const page of [first, second])
        await page.getByRole("status").getByText("0 waiting").waitFor();
      const other = await openWindow();
      await note(other.page, "offline in first").waitFor();
      await note(other.page, "offline in second").waitFor();
      expect(pageErrors).toEqual([]);
    }, 60_000);

    // Client-only: the backend makes no difference, so once.
    it.runIf(name === "reference")(
      "shows a command that fails to run, rather than dropping it silently",
      async () => {
        const { page } = await openWindow();
        // The disk refuses every write from here on: the run rejects.
        await page.evaluate(() => {
          IDBObjectStore.prototype.put = () => {
            throw new DOMException("The disk is full.", "QuotaExceededError");
          };
        });
        await add(page, "never saved");
        await page.getByRole("alert").getByText("The disk is full.").waitFor();
      },
      60_000,
    );
  });
});
