// Ported from sireline apps/mobile/src/lib/queue.test.ts, onto the protocol's command
// and receipt shapes. The per-user sending filter (sireline #181) stays in sireline.
import type { Receipt } from "@tideline/protocol";
import { describe, expect, it } from "vitest";

import {
  applyReceipts,
  counts,
  discard,
  markSent,
  openOutbox,
  type OutboxEntry,
  sendable,
  supersede,
} from "./index";
import { drivers } from "./test-fixture/drivers";

function entry(id: string, state: OutboxEntry["state"] = "queued"): OutboxEntry {
  return {
    scope: "a",
    command: { id, name: "notes.create", args: { id: "n1", title: "Fix the gate" } },
    state,
  };
}

const ids = (queue: readonly OutboxEntry[]) => queue.map((e) => e.command.id);

const failed = (id: string, status: "rejected" | "conflicted", code: string, message?: string) =>
  ({ id, status, code, message }) satisfies Receipt;

describe("a command's life in the outbox", () => {
  it("starts queued, and only queued or unanswered commands are sent", () => {
    const queue = [
      entry("a"),
      entry("b", "sent"),
      entry("c", "accepted"),
      entry("d", "conflicted"),
      entry("e", "rejected"),
      entry("f", "superseded"),
    ];

    expect(ids(sendable(queue))).toEqual(["a", "b"]);
  });

  it("when rejected, can be resent as it was under a new id (retry, after a server fix)", () => {
    const rejected = { ...entry("a", "rejected"), code: "internal_error", message: "Oops." };

    const [old, retry] = supersede(rejected, { id: "a2" });

    expect(old.state).toBe("superseded");
    expect(retry).toMatchObject({ state: "queued", command: { id: "a2" } });
    expect(retry.code).toBeUndefined();
    expect(retry.message).toBeUndefined();
    expect(retry.command.args).toEqual(rejected.command.args);
    expect(ids(sendable([old, retry]))).toEqual(["a2"]);
  });

  it("is marked sent when the push leaves", () => {
    expect(markSent([entry("a")], ["a"])[0]!.state).toBe("sent");
  });

  it("is synced only when the server's receipt says accepted", () => {
    const queue = markSent([entry("a"), entry("b"), entry("c")], ["a", "b", "c"]);

    const after = applyReceipts(queue, [
      { id: "a", status: "accepted", seq: 7 },
      failed("b", "conflicted", "version_conflict", "Someone renamed it first."),
      failed("c", "rejected", "not_found"),
    ]);

    expect(after.map((e) => [e.state, e.code])).toEqual([
      ["accepted", undefined],
      ["conflicted", "version_conflict"],
      ["rejected", "not_found"],
    ]);
    expect(after[0]!.seq).toBe(7);
    expect(after[1]!.message).toBe("Someone renamed it first.");
  });

  it("keeps what the server did, from the receipt", () => {
    const after = applyReceipts(markSent([entry("a")], ["a"]), [
      { id: "a", status: "accepted", seq: 1, result: { id: "n1" } },
    ]);

    expect(after[0]!.result).toEqual({ id: "n1" });
  });

  it("stays sent, not synced, and goes again when the push gets no answer", () => {
    const queue = applyReceipts(markSent([entry("a")], ["a"]), []);

    expect(queue[0]!.state).toBe("sent");
    expect(counts(queue).accepted).toBe(0);
    expect(ids(sendable(queue))).toEqual(["a"]);
  });

  it.each(["queued", "accepted"] as const)("ignores a receipt for a %s command", (state) => {
    const queue = [entry("a", state)];

    expect(applyReceipts(queue, [failed("a", "rejected", "x")])[0]!.state).toBe(state);
  });

  it("ignores a receipt for a command already superseded", () => {
    const queue = [entry("a", "superseded")];

    expect(applyReceipts(queue, [{ id: "a", status: "accepted", seq: 1 }])[0]!.state).toBe(
      "superseded",
    );
  });

  it("is replaced, not edited, when a person fixes or resolves it", () => {
    const original = { ...entry("a", "conflicted"), code: "version_conflict" };

    const [old, replacement] = supersede(original, {
      id: "a2",
      args: { id: "n1", title: "Fix the north gate" },
      base_versions: [{ kind: "note", id: "n1", version: 3 }],
    });

    expect(old.state).toBe("superseded");
    expect(replacement).toEqual({
      scope: "a",
      state: "queued",
      command: {
        id: "a2",
        name: "notes.create",
        args: { id: "n1", title: "Fix the north gate" },
        base_versions: [{ kind: "note", id: "n1", version: 3 }],
      },
    });
  });

  it.each(["sent", "accepted", "superseded"] as const)(
    "can't be replaced when %s: the server may have it, or it is already gone",
    (state) => {
      expect(() => supersede(entry("a", state), { id: "a2" })).toThrow();
    },
  );

  it("can't be replaced while the server may still be applying it", () => {
    expect(() => supersede(entry("a", "sent"), { id: "a2" })).toThrow(/sending/i);
  });
});

describe("discard", () => {
  it("drops a held command from the counts but keeps it in the outbox", () => {
    const queue = [discard(entry("a", "conflicted"))];

    expect(queue[0]!.state).toBe("superseded");
    expect(counts(queue)).toEqual({ queued: 0, sent: 0, accepted: 0, conflicted: 0, rejected: 0 });
  });

  it.each(["sent", "accepted"] as const)(
    "refuses a %s command: the server may have it",
    (state) => {
      expect(() => discard(entry("a", state))).toThrow();
    },
  );
});

describe("counts", () => {
  it("counts what the sync line shows, leaving superseded commands out", () => {
    expect(
      counts([
        entry("a"),
        entry("b", "sent"),
        entry("c", "accepted"),
        entry("d", "accepted"),
        entry("e", "conflicted"),
        entry("f", "rejected"),
        entry("g", "superseded"),
      ]),
    ).toEqual({ queued: 1, sent: 1, accepted: 2, conflicted: 1, rejected: 1 });
  });
});

let dbCount = 0;
const freshName = () => `tideline-outbox-test-${++dbCount}`;

describe.each(drivers)("the persisted outbox on $name", (driver) => {
  async function open(name: string) {
    const storage = await driver.open(name);
    return { storage, outbox: await openOutbox(storage) };
  }

  it("keeps a queued command across a reload", async () => {
    const name = freshName();
    const first = await open(name);
    const saved = first.outbox.update((q) => [...q, entry("a")]);
    expect(first.outbox.all()).toEqual([entry("a")]); // shows before the disk write settles
    await saved;
    first.storage.close();

    const second = await open(name);
    expect(second.outbox.all()).toEqual([entry("a")]);
    second.storage.close();
  });

  it("keeps order and every transition across a reload", async () => {
    const name = freshName();
    const first = await open(name);
    // Ids that sort against insertion order: the outbox order is the order they arrived.
    await first.outbox.update((q) => [...q, entry("z"), entry("m"), entry("a")]);
    await first.outbox.update((q) => markSent(q, ["z", "m"]));
    await first.outbox.update((q) =>
      applyReceipts(q, [{ id: "z", status: "accepted", seq: 4 }, failed("m", "rejected", "x")]),
    );
    await first.outbox.update((q) =>
      q.flatMap((e) => (e.command.id === "m" ? supersede(e, { id: "b" }) : [e])),
    );
    const before = first.outbox.all();
    first.storage.close();

    const second = await open(name);
    expect(second.outbox.all()).toEqual(before);
    expect(second.outbox.all().map((e) => [e.command.id, e.state])).toEqual([
      ["z", "accepted"],
      ["m", "superseded"],
      ["b", "queued"],
      ["a", "queued"],
    ]);
    second.storage.close();
  });

  it("forgets a command a transition drops", async () => {
    const name = freshName();
    const first = await open(name);
    await first.outbox.update((q) => [...q, entry("a", "accepted"), entry("b")]);
    await first.outbox.update((q) => q.filter((e) => e.state !== "accepted"));
    first.storage.close();

    const second = await open(name);
    expect(ids(second.outbox.all())).toEqual(["b"]);
    second.storage.close();
  });
});
