// One browser tab of the many-tabs test (tabs.test.ts): a client on the notes demo, as ann.
import { collection, openClient, type ApplierTx } from "../index";

// `?on_demand` opens another database, holding notes on demand.
const onDemand = new URLSearchParams(location.search).has("on_demand");
const collections = {
  note: collection<{ title: string }>(onDemand ? { mode: "on_demand" } : undefined),
};
type Collections = typeof collections;
const appliers = {
  "notes.create": (tx: ApplierTx<Collections>, args: { id: string; title: string }) =>
    tx.put("note", args.id, { title: args.title }),
};

const client = await openClient({
  name: onDemand ? "tabs-test-on-demand" : "tabs-test",
  schemaHash: "1",
  url: "/api",
  scopes: ["a"],
  headers: { authorization: "Bearer ann" },
  collections,
  appliers,
});
Object.assign(globalThis, { client });
