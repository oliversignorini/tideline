import "fake-indexeddb/auto";

import type { Row } from "@tideline/protocol";
import { describe, expect, it, vi } from "vitest";

import { openIndexedDbStorage, openLocalStore } from "./index";

let dbCount = 0;
const freshName = () => `tideline-test-${++dbCount}`;

const note = (id: string, title: string, version = 1): Row => ({
  kind: "note",
  id,
  version,
  data: { title },
});

async function open(name: string, schemaHash = "h1") {
  const storage = await openIndexedDbStorage(name);
  return { storage, store: await openLocalStore({ storage, schemaHash }) };
}

describe("local store", () => {
  it("keeps rows across a reload", async () => {
    const name = freshName();
    const first = await open(name);
    await first.store.write({ put: [note("a", "one"), note("b", "two")] });
    await first.store.write({ delete: [{ kind: "note", id: "b", version: 2 }] });
    first.storage.close();

    const second = await open(name);
    expect(second.store.collection("note").all()).toEqual([note("a", "one")]);
    expect(second.store.collection("note").get("a")).toEqual(note("a", "one"));
    expect(second.store.collection("note").get("b")).toBeUndefined();
    second.storage.close();
  });

  it("clears rows but keeps the outbox when the schema hash changes", async () => {
    const name = freshName();
    const first = await open(name, "h1");
    await first.store.write({ put: [note("a", "one")] });
    const pending = { id: "c1", name: "note.create", args: {}, state: "queued" };
    await first.storage.write([{ type: "put", store: "outbox", key: "c1", value: pending }]);
    first.storage.close();

    const second = await open(name, "h2");
    expect(second.store.collection("note").all()).toEqual([]);
    expect(await second.storage.getAll("outbox")).toEqual([pending]);
    await second.store.write({ put: [note("z", "new")] });
    second.storage.close();

    // The new hash is recorded: opening again with it keeps the data.
    const third = await open(name, "h2");
    expect(third.store.collection("note").all()).toEqual([note("z", "new")]);
    third.storage.close();
  });

  it("shows a write at once and tells subscribers of that kind only", async () => {
    const { storage, store } = await open(freshName());
    const notes = vi.fn();
    const tasks = vi.fn();
    store.collection("note").subscribe(notes);
    const unsubscribe = store.collection("task").subscribe(tasks);

    const done = store.write({ put: [note("a", "one")] });
    expect(store.collection("note").get("a")).toEqual(note("a", "one"));
    expect(notes).toHaveBeenCalledTimes(1);
    expect(tasks).not.toHaveBeenCalled();
    await done;

    unsubscribe();
    await store.write({ put: [{ kind: "task", id: "t", version: 1, data: {} }] });
    expect(tasks).not.toHaveBeenCalled();
    storage.close();
  });

  it("keeps the same snapshot until its collection changes", async () => {
    const { storage, store } = await open(freshName());
    const notes = store.collection("note");
    await store.write({ put: [note("a", "one")] });
    const before = notes.all();
    expect(notes.all()).toBe(before);

    await store.write({ put: [{ kind: "task", id: "t", version: 1, data: {} }] });
    expect(notes.all()).toBe(before);

    await store.write({ put: [note("a", "two", 2)] });
    expect(notes.all()).not.toBe(before);
    expect(notes.all()).toEqual([note("a", "two", 2)]);
    storage.close();
  });
});
