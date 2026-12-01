// One browser tab of the many-tabs test (tabs.test.ts): a client on the notes demo, as ann.
import { openClient, type Applier } from "../index";

const appliers: Record<string, Applier> = {
  "notes.create": (tx, args) => tx.put("note", args.id as string, { title: args.title }),
};

const client = await openClient({
  name: "tabs-test",
  schemaHash: "1",
  url: "/api",
  scopes: ["a"],
  headers: { authorization: "Bearer ann" },
  appliers,
});
Object.assign(globalThis, { client });
