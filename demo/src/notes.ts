// The notes demo's definitions: the reference server's notes commands (protocol demo.ts), each
// with the local applier that shows its result at once.
import { collection, type ApplierTx } from "@tideline/client";
import { createTideline } from "@tideline/react";

export const collections = { note: collection<{ title: string }>() };
type Tx = ApplierTx<typeof collections>;

export const appliers = {
  "notes.create": (tx: Tx, args: { id: string; title: string }) =>
    tx.put("note", args.id, { title: args.title }),
  "notes.rename": (tx: Tx, args: { id: string; title: string }) => {
    const note = tx.get("note", args.id);
    if (!note) throw new Error("No such note.");
    tx.put("note", args.id, { ...note.data, title: args.title });
  },
  "notes.delete": (tx: Tx, args: { id: string }) => tx.delete("note", args.id),
};

export const { Provider, useCollection, useCommand, useSyncStatus } = createTideline({
  collections,
  appliers,
});
