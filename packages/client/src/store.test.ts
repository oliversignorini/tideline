import type { Row } from "@tideline/protocol";
import { describe, expect, it, vi } from "vitest";

import { openLocalStore } from "./index";
import { drivers } from "./test-fixture/drivers";

let dbCount = 0;
const freshName = () => `tideline-test-${++dbCount}`;

const note = (id: string, title: string, version = 1): Row => ({
  kind: "note",
  id,
  version,
  data: { title },
});

describe.each(drivers)("local store on $name", (driver) => {
  async function open(name: string, schemaHash: string | Record<string, string> = "h1") {
    const storage = await driver.open(name);
    const store = await openLocalStore({ storage, schemaHash });
    // Read from disk; a kind reloading for a new hash is never loaded without sync.
    await Promise.all([store.load("note"), store.load("task")]);
    return { storage, store };
  }

  it("rereads its rows from disk on reload, dropping what disk doesn't have", async () => {
    const { storage, store } = await open(freshName());
    await store.write({ put: [note("a", "one"), note("b", "two")] });
    // Another tab's writes, straight to disk.
    await storage.write([
      { type: "delete", store: "rows", key: "note/a" },
      { type: "put", store: "rows", key: "note/c", value: note("c", "three") },
    ]);
    const listener = vi.fn();
    store.collection("note").subscribe(listener);

    await store.reload();
    expect(store.collection("note").all()).toEqual([note("b", "two"), note("c", "three")]);
    expect(listener).toHaveBeenCalled();
    storage.close();
  });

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

  it("clears a copy kept under the single v1 hash once, then keeps it under per-kind hashes", async () => {
    const name = freshName();
    const v1 = await open(name, "h1");
    await v1.store.write({ put: [note("a", "one")] });
    v1.storage.close();

    const first = await open(name, { note: "1", task: "1" });
    expect(first.store.collection("note").all()).toEqual([]);
    await first.store.write({ put: [note("b", "two")] });
    first.storage.close();

    const second = await open(name, { note: "1", task: "1" });
    expect(second.store.collection("note").all()).toEqual([note("b", "two")]);
    second.storage.close();
  });

  it("clears only the kind whose hash changed", async () => {
    const name = freshName();
    const task: Row = { kind: "task", id: "t", version: 1, data: { title: "task" } };
    const first = await open(name, { note: "1", task: "1" });
    await first.store.write({ put: [note("a", "one"), task] });
    first.storage.close();

    const second = await open(name, { note: "2", task: "1" });
    expect(second.store.collection("note").all()).toEqual([]);
    expect(second.store.collection("task").all()).toEqual([task]);
    expect(second.store.reloading()).toEqual(["note"]);
    expect(second.store.collection("note").read().loaded).toBe(false);
    expect(second.store.collection("task").read().loaded).toBe(true);
    second.storage.close();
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

  it("rejects a failed disk write, writes none of it, and keeps memory ahead", async () => {
    const { storage, store } = await open(freshName());
    // A function can't be stored, so this put fails the whole write.
    const bad = { kind: "note", id: "b", version: 1, data: { f: () => 0 } } as Row;

    await expect(
      storage.write([
        { type: "put", store: "rows", key: "note/a", value: note("a", "one") },
        { type: "put", store: "rows", key: "note/b", value: bad },
      ]),
    ).rejects.toThrow();
    expect(await storage.getAll("rows")).toEqual([]);

    await expect(store.write({ put: [note("a", "one"), bad] })).rejects.toThrow();
    expect(store.collection("note").get("a")).toEqual(note("a", "one"));
    expect(await storage.getAll("rows")).toEqual([]);
    storage.close();
  });

  it("lands writes and reads issued together, each whole", async () => {
    const { storage } = await open(freshName());
    const put = (id: string) =>
      ({ type: "put", store: "rows", key: `note/${id}`, value: note(id, id) }) as const;
    const [, , read] = await Promise.all([
      storage.write([put("a"), put("b")]),
      storage.write([put("c"), { type: "delete", store: "rows", key: "note/a" }]),
      storage.getAll("rows"),
    ]);
    expect(read).toEqual([note("b", "b"), note("c", "c")]);
    storage.close();
  });

  it("still tells every subscriber and saves when one subscriber throws", async () => {
    const { storage, store } = await open(freshName());
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("boom");
    const later = vi.fn();
    store.collection("note").subscribe(() => {
      throw boom;
    });
    store.collection("note").subscribe(later);
    store.collection("task").subscribe(later);

    const saved = store.write({
      put: [note("a", "one"), { kind: "task", id: "t", version: 1, data: {} }],
    });
    expect(later).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(boom);
    await saved;
    expect(await storage.getAll("rows")).toHaveLength(2);
    error.mockRestore();
    storage.close();
  });
});
