// One browser tab of the many-tabs test (tabs.test.ts): a client on the notes demo, as ann.
import { collection, openClient, type ApplierTx } from "../index";

// `?on_demand` opens another database, holding notes on demand.
const search = new URLSearchParams(location.search);
const onDemand = search.has("on_demand");
// `?note_hash=<h>` opens another database, with a per-kind schema hash for note.
const noteHash = search.get("note_hash");
const collections = {
  note: collection<{ title: string }>(onDemand ? { mode: "on_demand" } : undefined),
};
type Collections = typeof collections;
const appliers = {
  "notes.create": (tx: ApplierTx<Collections>, args: { id: string; title: string }) =>
    tx.put("note", args.id, { title: args.title }),
};

const client = await openClient({
  name: noteHash ? "tabs-test-per-kind" : onDemand ? "tabs-test-on-demand" : "tabs-test",
  schemaHash: noteHash ? { note: noteHash } : "1",
  url: "/api",
  scopes: ["a"],
  headers: { authorization: "Bearer ann" },
  collections,
  appliers,
});
Object.assign(globalThis, { client });
