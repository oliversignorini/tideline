import "fake-indexeddb/auto";

import type { Receipt, Row } from "@tideline/protocol";
import { describe, expect, it, vi } from "vitest";

import {
  type Applier,
  acknowledge,
  applyReceipts,
  markSent,
  openCommands,
  openIndexedDbStorage,
  openLocalStore,
  type LocalStore,
  openOutbox,
  type OutboxEntry,
} from "./index";

/** Waits until each kind is read from disk: the store reads a kind on first use. */
const loaded = (store: LocalStore, ...kinds: string[]) =>
  Promise.all(
    kinds.map((kind) => vi.waitFor(() => expect(store.collection(kind).read().loaded).toBe(true))),
  );

let dbCount = 0;
const freshName = () => `tideline-commands-${++dbCount}`;

const note = (id: string, title: string, version = 1): Row => ({
  kind: "note",
  id,
  version,
  data: { title },
});

const appliers: Record<string, Applier> = {
  "notes.create": (tx, args) => tx.put("note", args.id as string, { title: args.title }),
  "notes.rename": (tx, args) => {
    const n = tx.get("note", args.id as string);
    if (!n) throw new Error("No such note.");
    tx.put("note", args.id as string, { ...n.data, title: args.title });
  },
  "notes.append": (tx, args) => {
    const n = tx.get("note", args.id as string);
    if (!n) throw new Error("No such note.");
    tx.put("note", args.id as string, { ...n.data, title: `${n.data.title}${args.text}` });
  },
  "notes.delete": (tx, args) => tx.delete("note", args.id as string),
};

async function open(name = freshName()) {
  const storage = await openIndexedDbStorage(name);
  const store = await openLocalStore({ storage, schemaHash: "h1" });
  await loaded(store, "note");
  const outbox = await openOutbox(storage);
  const commands = openCommands({ store, outbox, appliers });
  const notes = store.collection("note");
  return { storage, store, outbox, commands, notes };
}

const titles = (rows: readonly Row[]) => rows.map((r) => r.data.title).sort();

describe("commands and local appliers", () => {
  it("shows a command's result at once and queues it", async () => {
    const { storage, outbox, commands, notes } = await open();
    const saved = commands.run("a", "notes.create", { id: "n1", title: "Buy rope" });
    // Before the outbox write settles: the view already has it.
    expect(notes.get("n1")?.data).toEqual({ title: "Buy rope" });
    const id = await saved;
    expect(outbox.all()).toEqual([
      {
        scope: "a",
        command: { id, name: "notes.create", args: { id: "n1", title: "Buy rope" } },
        state: "queued",
      },
    ]);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    storage.close();
  });

  it("sends base versions only when the caller asks for a version check", async () => {
    const { storage, outbox, commands } = await open();
    const based = [{ kind: "note", id: "n1", version: 3 }];
    await commands.run("a", "notes.create", { id: "n1", title: "t" }, { base_versions: based });
    await commands.run("a", "notes.create", { id: "n2", title: "t" });
    expect(outbox.all().map((e) => e.command.base_versions)).toEqual([based, undefined]);
    storage.close();
  });

  it("refuses an unknown command or one whose applier throws, and queues nothing", async () => {
    const { storage, outbox, commands, notes } = await open();
    await expect(commands.run("a", "notes.nope", {})).rejects.toThrow(/notes\.nope/);
    // A name the server's schema refuses would fail its whole push.
    await expect(commands.run("a", "Notes.Create", {})).rejects.toThrow(/not a command name/);
    await expect(commands.run("a", "notes.rename", { id: "x", title: "t" })).rejects.toThrow(
      "No such note.",
    );
    expect(outbox.all()).toEqual([]);
    expect(notes.all()).toEqual([]);
    storage.close();
  });

  it("keeps an applier's half-done writes out when it throws", async () => {
    const { storage, store, outbox, notes } = await open();
    const half: Applier = (tx) => {
      tx.put("note", "h", { title: "half" });
      throw new Error("stop");
    };
    const commands = openCommands({ store, outbox, appliers: { half } });
    await expect(commands.run("a", "half", {})).rejects.toThrow("stop");
    expect(notes.get("h")).toBeUndefined();
    expect(outbox.all()).toEqual([]);
    storage.close();
  });

  it("rolls a rejected or conflicted command back", async () => {
    const { storage, store, outbox, commands, notes } = await open();
    await store.write({ put: [note("n1", "Fix the gate")] });
    const rename = await commands.run("a", "notes.rename", { id: "n1", title: "Fix the fence" });
    const create = await commands.run("a", "notes.create", { id: "n2", title: "Buy rope" });
    expect(titles(notes.all())).toEqual(["Buy rope", "Fix the fence"]);

    await outbox.update((q) => markSent(q, [rename, create]));
    const receipts: Receipt[] = [
      { id: rename, status: "conflicted", code: "version_conflict" },
      { id: create, status: "rejected", code: "forbidden" },
    ];
    await outbox.update((q) => applyReceipts(q, receipts));
    commands.rebase();

    expect(titles(notes.all())).toEqual(["Fix the gate"]);
    expect(notes.get("n2")).toBeUndefined();
    storage.close();
  });

  it("re-applies pending commands on top of pulled server state", async () => {
    const { storage, store, outbox, commands, notes } = await open();
    await store.write({ put: [note("n1", "rope")] });
    const accepted = await commands.run("a", "notes.append", { id: "n1", text: "!" });
    const pending = await commands.run("a", "notes.append", { id: "n1", text: "?" });
    expect(notes.get("n1")?.data.title).toBe("rope!?");

    // The server took the first command at seq 7; the second is still on its way.
    await outbox.update((q) => markSent(q, [accepted]));
    await outbox.update((q) => applyReceipts(q, [{ id: accepted, status: "accepted", seq: 7 }]));

    // A pull before seq 7: someone else renamed the note. Both commands go on top.
    await store.write({ put: [note("n1", "cord", 2)] });
    commands.rebase();
    expect(notes.get("n1")).toEqual(note("n1", "cord!?", 2));

    // A pull reaching seq 7 carries the accepted command's effect: it is dropped, not applied twice.
    await store.write({ put: [note("n1", "cord!", 3)] });
    await outbox.update((q) => acknowledge(q, "a", 7));
    commands.rebase();
    expect(outbox.all().map((e) => e.command.id)).toEqual([pending]);
    expect(notes.get("n1")).toEqual(note("n1", "cord!?", 3));

    // The server deletes the note: the pending append can't apply and shows nothing.
    await store.write({ delete: [{ kind: "note", id: "n1", version: 4 }] });
    commands.rebase();
    expect(notes.get("n1")).toBeUndefined();
    expect(store.synced("note", "n1")).toBeUndefined();
    storage.close();
  });

  it("shows queued commands again after a reload", async () => {
    const name = freshName();
    const first = await open(name);
    await first.store.write({ put: [note("n1", "rope")] });
    await first.commands.run("a", "notes.delete", { id: "n1" });
    await first.commands.run("a", "notes.create", { id: "n2", title: "cord" });
    first.storage.close();

    const second = await open(name);
    expect(second.store.synced("note", "n1")).toEqual(note("n1", "rope"));
    expect(titles(second.notes.all())).toEqual(["cord"]);
    second.storage.close();
  });

  it("tells subscribers when a rebase changes their kind", async () => {
    const { storage, outbox, commands, store } = await open();
    const id = await commands.run("a", "notes.create", { id: "n1", title: "rope" });
    let calls = 0;
    store.collection("note").subscribe(() => calls++);
    await outbox.update((q) => markSent(q, [id]));
    await outbox.update((q) => applyReceipts(q, [{ id, status: "rejected", code: "nope" }]));
    commands.rebase();
    expect(calls).toBe(1);
    expect(store.collection("note").all()).toEqual([]);
    storage.close();
  });
});

describe("acknowledge", () => {
  const entry = (id: string, state: OutboxEntry["state"], seq?: number, scope = "a") =>
    ({ scope, command: { id, name: "x", args: {} }, state, seq }) as OutboxEntry;

  it("drops accepted commands of that scope a pull has reached", () => {
    const queue = [
      entry("old", "accepted", 3),
      entry("edge", "accepted", 5),
      entry("ahead", "accepted", 9),
      entry("other", "accepted", 1, "b"),
      entry("q", "queued"),
      entry("r", "rejected"),
    ];
    expect(acknowledge(queue, "a", 5).map((e) => e.command.id)).toEqual([
      "ahead",
      "other",
      "q",
      "r",
    ]);
    // A reset drops every accepted command of the scope, whatever its seq.
    expect(acknowledge(queue, "a", Infinity).map((e) => e.command.id)).toEqual(["other", "q", "r"]);
  });
});
