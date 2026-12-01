// One browser tab of the many-tabs test (tabs.test.ts): a client on the notes demo, as ann.
import { openClient, type ApplierTx, type CollectionDef } from "../index";

type Collections = { note: CollectionDef<{ title: string }> };
const appliers = {
  "notes.create": (tx: ApplierTx<Collections>, args: { id: string; title: string }) =>
    tx.put("note", args.id, { title: args.title }),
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
