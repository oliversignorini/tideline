// openClient without Web Locks: an Expo app on the SQLite driver leads alone, as React Native
// has neither Web Locks nor BroadcastChannel; a browser page without them refuses to open.
import { createDemoServer } from "@tideline/protocol/demo";
import { afterEach, expect, it, vi } from "vitest";

import { collection, openClient, type ApplierTx } from "./index";
import { drivers } from "./test-fixture/drivers";

const collections = { note: collection<{ title: string }>() };
const appliers = {
  "notes.create": (tx: ApplierTx<typeof collections>, args: { id: string; title: string }) =>
    tx.put("note", args.id, { title: args.title }),
};
const sqlite = drivers.find((d) => d.name === "SQLite")!;

afterEach(() => vi.unstubAllGlobals());

it("syncs through the SQLite driver with no Web Locks or BroadcastChannel", async () => {
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("BroadcastChannel", undefined);
  const server = createDemoServer();
  const storage = await sqlite.open("client-expo");
  const client = await openClient({
    name: "client-expo",
    schemaHash: "1",
    url: "http://tideline.test",
    scopes: ["a"],
    headers: { authorization: "Bearer ann" },
    collections,
    appliers,
    storage,
    fetch: async (input, init) => server.handle(new Request(input, init)),
  });

  await vi.waitFor(() => expect(client.leading()).toBe(true));
  await client.commands.run("a", "notes.create", { id: "n1", title: "from the phone" });
  await client.sync();
  await vi.waitFor(() => expect(client.status().pending).toBe(0));

  const pulled = await server.handle(
    new Request("http://tideline.test/pull?scope=a&limit=2000", {
      headers: { authorization: "Bearer ann" },
    }),
  );
  expect(JSON.stringify(await pulled.json())).toContain("from the phone");
  // On disk in SQLite, not only in memory.
  expect(await storage.get("rows", "note/n1")).toMatchObject({ data: { title: "from the phone" } });
  client.close();
});

it("refuses to open in a browser without Web Locks rather than run two leaders", async () => {
  // What a browser shows a page on plain http off localhost: no navigator.locks.
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("isSecureContext", false);
  await expect(
    openClient({
      name: "client-insecure",
      schemaHash: "1",
      url: "http://tideline.test",
      scopes: ["a"],
      collections,
      appliers,
    }),
  ).rejects.toThrow(/Web Locks.*secure context/);
});
