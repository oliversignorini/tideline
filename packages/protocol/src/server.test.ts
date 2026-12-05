// One test per rule in docs/protocol.md, against the reference server's fetch handler.
import { randomUUID } from "node:crypto";

import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Server } from "node:http";

import type { Command, PullResponse, PushResponse, Receipt, StreamEvent } from "./index";
import { MAX_PUSH_BYTES, schema } from "./index";
import { CommandError, createReferenceServer, type ReferenceServer } from "./server";

const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(schema);
const valid = (def: string, value: unknown) => {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${def}`)!;
  if (!check(value)) throw new Error(`${def}: ${JSON.stringify(check.errors)}`);
  return value;
};

// Each http.Server listen() starts, so a test can wait on its events instead of sleeping.
const httpServers = vi.hoisted(() => [] as Server[]);
vi.mock("node:http", async (importOriginal) => {
  const http = await importOriginal<typeof import("node:http")>();
  const createServer = ((...args: Parameters<typeof http.createServer>) => {
    const s = http.createServer(...args);
    httpServers.push(s);
    return s;
  }) as typeof http.createServer;
  return { ...http, createServer };
});

// ann reads and writes scopes a and b; bob reads and writes b only; cat only reads b.
const READS: Record<string, string[]> = { ann: ["a", "b"], bob: ["b"], cat: ["b"] };
const WRITES: Record<string, string[]> = { ann: ["a", "b"], bob: ["b"] };
let runs = 0;
let server: ReferenceServer;
/** The host's grant table, as `user:id`: rows each user may not see. */
let hidden: Set<string>;

beforeEach(() => {
  runs = 0;
  hidden = new Set();
  server = createReferenceServer({
    canSee: (user, _scope, row) => !hidden.has(`${user}:${row.id}`),
    authenticate: (req) => req.headers.get("authorization")?.replace(/^Bearer /, "") || null,
    canRead: (user, scope) => READS[user]?.includes(scope) ?? false,
    canWrite: (user, scope) => WRITES[user]?.includes(scope) ?? false,
    windows: { note: { short: (_user, row) => String(row.data.title).length <= 4 } },
    commands: {
      "notes.create": (tx, args) => {
        runs++;
        if (typeof args.title !== "string") throw new CommandError("invalid_args", "No title.");
        tx.put("note", args.id as string, { title: args.title });
        return { id: args.id };
      },
      "notes.rename": (tx, args) => {
        const note = tx.get("note", args.id as string);
        if (!note) throw new CommandError("not_found");
        tx.put("note", args.id as string, { ...note.data, title: args.title });
      },
      "notes.delete": (tx, args) => tx.delete("note", args.id as string),
      "notes.retitle_twice": (tx, args) => {
        tx.put("note", args.id as string, { title: "first" });
        tx.put("note", args.id as string, { title: args.title });
      },
      "notes.flicker": (tx, args) => {
        tx.put("note", args.id as string, { title: "gone" });
        tx.delete("note", args.id as string);
      },
      "notes.boom": (tx, args) => {
        tx.put("note", args.id as string, { title: "half" });
        throw new Error("boom");
      },
      "notes.taken": (tx, args) => {
        tx.put("note", args.id as string, { title: "half" });
        throw new CommandError("slot_taken", "Someone booked it first.", "conflicted");
      },
      "notes.hide_from": (tx, args) => {
        hidden.add(`${args.user}:${args.id}`);
        tx.visibilityChanged(args.user as string, "note", args.id as string);
      },
      "notes.mine": (tx) => {
        if (tx.user !== "ann") throw new CommandError("permission_denied");
      },
    },
  });
});

afterEach(() => void vi.restoreAllMocks());

const call = (user: string | null, path: string, init: RequestInit = {}) =>
  server.handle(
    new Request(`http://test${path}`, {
      ...init,
      headers: user ? { authorization: `Bearer ${user}` } : {},
    }),
  );

async function pull(user: string, query: Record<string, string | number>) {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
  const res = await call(user, `/pull?${qs}`);
  expect(res.status).toBe(200);
  return valid("PullResponse", await res.json()) as PullResponse;
}

const rawPush = (user: string | null, body: unknown) =>
  call(user, "/push", { method: "POST", body: JSON.stringify(body) });

async function push(user: string, scope: string, commands: Command[]) {
  const res = await rawPush(user, { scope, commands });
  expect(res.status).toBe(200);
  return (valid("PushResponse", await res.json()) as PushResponse).results;
}

const cmd = (name: string, args: Record<string, unknown>, extra: Partial<Command> = {}) => ({
  id: randomUUID(),
  name,
  args,
  ...extra,
});

async function create(scope: string, title = "Buy rope", user = "ann") {
  const id = randomUUID();
  const [receipt] = await push(user, scope, [cmd("notes.create", { id, title })]);
  expect(receipt?.status).toBe("accepted");
  return id;
}

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect((valid("ErrorResponse", await res.json()) as { error: { code: string } }).error.code).toBe(
    code,
  );
}

describe("pull", () => {
  it("bootstraps a scope with every row, at its last seq", async () => {
    const one = await create("a", "one");
    const two = await create("a", "two");
    const page = await pull("ann", { scope: "a" });
    expect(page).toMatchObject({ scope: "a", seq: 2, epoch: "e1", has_more: false, reset: false });
    expect(page.rows).toEqual([
      { kind: "note", id: one, version: 1, data: { title: "one" } },
      { kind: "note", id: two, version: 1, data: { title: "two" } },
    ]);
    expect(page.deleted).toEqual([]);
  });

  it("returns only what changed after since, and since itself when nothing did", async () => {
    await create("a", "old");
    const fresh = await create("a", "new");
    const page = await pull("ann", { scope: "a", since: 1, epoch: "e1" });
    expect(page.rows.map((r) => r.id)).toEqual([fresh]);
    expect(page.seq).toBe(2);
    const empty = await pull("ann", { scope: "a", since: 2, epoch: "e1" });
    expect(empty).toMatchObject({ seq: 2, rows: [], deleted: [], has_more: false, reset: false });
  });

  it("returns a row changed several times once, at its current state", async () => {
    const id = await create("a");
    await push("ann", "a", [
      cmd("notes.rename", { id, title: "Buy more rope" }),
      cmd("notes.rename", { id, title: "Buy all the rope" }),
    ]);
    const page = await pull("ann", { scope: "a" });
    expect(page.rows).toEqual([
      { kind: "note", id, version: 3, data: { title: "Buy all the rope" } },
    ]);
    expect(page.seq).toBe(3);
  });

  it("puts a deleted row in deleted, its version raised by the delete", async () => {
    const id = await create("a");
    await push("ann", "a", [cmd("notes.delete", { id })]);
    const page = await pull("ann", { scope: "a" });
    expect(page.rows).toEqual([]);
    expect(page.deleted).toEqual([{ kind: "note", id, version: 2 }]);
    const since = await pull("ann", { scope: "a", since: 1, epoch: "e1" });
    expect(since.deleted).toEqual([{ kind: "note", id, version: 2 }]);
  });

  it("raises a row's version once per command, however often it writes the row", async () => {
    const id = await create("a");
    await push("ann", "a", [cmd("notes.retitle_twice", { id, title: "last" })]);
    const page = await pull("ann", { scope: "a", since: 1, epoch: "e1" });
    expect(page.seq).toBe(2);
    expect(page.rows).toMatchObject([{ id, version: 2, data: { title: "last" } }]);
  });

  it("logs nothing for a row one command creates and deletes", async () => {
    await create("a");
    const [receipt] = await push("ann", "a", [cmd("notes.flicker", { id: randomUUID() })]);
    expect(receipt).toMatchObject({ status: "accepted", seq: 1 });
    expect(await pull("ann", { scope: "a", since: 1, epoch: "e1" })).toMatchObject({
      seq: 1,
      rows: [],
      deleted: [],
    });
  });

  it("logs nothing for a tombstoned row one command re-creates and deletes", async () => {
    const id = await create("a");
    await push("ann", "a", [cmd("notes.delete", { id })]);
    const [receipt] = await push("ann", "a", [cmd("notes.flicker", { id })]);
    expect(receipt).toMatchObject({ status: "accepted", seq: 2 });
  });

  it("pages by limit, with has_more and the page's last seq", async () => {
    for (let i = 0; i < 5; i++) await create("a", `n${i}`);
    const first = await pull("ann", { scope: "a", limit: 2 });
    expect(first).toMatchObject({ seq: 2, has_more: true });
    expect(first.rows.map((r) => r.data.title)).toEqual(["n0", "n1"]);
    const last = await pull("ann", { scope: "a", since: 4, epoch: "e1", limit: 2 });
    expect(last).toMatchObject({ seq: 5, has_more: false });
  });

  it("defaults limit to 500 and caps it at 2000", async () => {
    for (let i = 0; i < 2001; i++) await create("a", `n${i}`);
    expect(await pull("ann", { scope: "a" })).toMatchObject({ seq: 500, has_more: true });
    expect(await pull("ann", { scope: "a", limit: 5000 })).toMatchObject({
      seq: 2000,
      has_more: true,
    });
  });

  it("keeps seq and rows per scope", async () => {
    await create("a");
    await create("a");
    const b = await create("b");
    const page = await pull("ann", { scope: "b" });
    expect(page.seq).toBe(1);
    expect(page.rows.map((r) => r.id)).toEqual([b]);
  });

  it("answers 400 to a malformed query", async () => {
    await expectError(await call("ann", "/pull"), 400, "invalid_request");
    await expectError(await call("ann", "/pull?scope=a&since=x"), 400, "invalid_request");
    await expectError(await call("ann", "/pull?scope=a&since=-1"), 400, "invalid_request");
    await expectError(await call("ann", "/pull?scope=a&epoch="), 400, "invalid_request");
  });

  it("answers 401 without a user and 403 for a scope the caller may not read", async () => {
    await expectError(await call(null, "/pull?scope=a"), 401, "unauthenticated");
    await expectError(await call("bob", "/pull?scope=a"), 403, "scope_forbidden");
  });

  it("answers 426 to another protocol version before routing, so no route skips it", async () => {
    const headers = { "tideline-protocol": "2" };
    for (const req of [
      new Request("http://test/nope", { headers }),
      new Request("http://test/pull?scope=a", { method: "DELETE", headers }),
    ])
      await expectError(await server.handle(req), 426, "protocol_mismatch");
  });
});

describe("epoch and reset", () => {
  it("does not reset a bootstrap, with or without an epoch", async () => {
    await create("a");
    expect((await pull("ann", { scope: "a" })).reset).toBe(false);
    expect((await pull("ann", { scope: "a", epoch: "stale" })).reset).toBe(false);
  });

  it("resets when since is above 0 and the epoch is missing", async () => {
    await create("a", "one");
    await create("a", "two");
    const page = await pull("ann", { scope: "a", since: 1 });
    expect(page).toMatchObject({ reset: true, seq: 2, epoch: "e1" });
    expect(page.rows).toHaveLength(2);
  });

  it("resets a client on an old epoch once the epoch moves", async () => {
    await create("a");
    server.bumpEpoch("a");
    const page = await pull("ann", { scope: "a", since: 1, epoch: "e1" });
    expect(page).toMatchObject({ reset: true, epoch: "e2" });
    expect(page.rows).toHaveLength(1);
    expect((await pull("ann", { scope: "a", since: 1, epoch: "e2" })).reset).toBe(false);
  });

  it("resets when since is past the scope's last seq, as after a restore", async () => {
    const kept = await create("a", "kept");
    const before = server.snapshot("a");
    await create("a", "lost");
    await create("a", "lost too");
    server.restore("a", before, { keepEpoch: true });
    const page = await pull("ann", { scope: "a", since: 3, epoch: "e1" });
    expect(page).toMatchObject({ reset: true, seq: 1 });
    expect(page.rows.map((r) => r.id)).toEqual([kept]);
  });

  it("moves the epoch on a restore, so a client past the restored point starts over", async () => {
    const kept = await create("a", "kept");
    const before = server.snapshot("a");
    await push("ann", "a", [cmd("notes.rename", { id: kept, title: "rolled back" })]);
    server.restore("a", before);
    const page = await pull("ann", { scope: "a", since: 1, epoch: "e1" });
    expect(page).toMatchObject({ reset: true, epoch: "e2", seq: 1 });
    expect(page.rows).toMatchObject([{ id: kept, data: { title: "kept" } }]);
  });
});

describe("push", () => {
  it("runs commands in order and answers each with a receipt, in order", async () => {
    const id = randomUUID();
    const commands = [
      cmd("notes.create", { id, title: "Fix the gate" }),
      cmd("notes.rename", { id, title: "Fix the gate now" }),
    ];
    const results = await push("ann", "a", commands);
    expect(results).toEqual([
      { id: commands[0]!.id, status: "accepted", seq: 1, result: { id } },
      { id: commands[1]!.id, status: "accepted", seq: 2 },
    ]);
  });

  it("gives an accepted receipt the seq a pull must reach to carry its effects", async () => {
    await create("a");
    const id = randomUUID();
    const [receipt] = await push("ann", "a", [cmd("notes.create", { id, title: "x" })]);
    const page = await pull("ann", { scope: "a", since: 1, epoch: "e1" });
    expect(page.seq).toBe((receipt as Receipt & { seq: number }).seq);
    expect(page.rows.map((r) => r.id)).toEqual([id]);
  });

  it("answers a command that writes nothing with the scope's current seq", async () => {
    await create("a");
    expect(await push("ann", "a", [cmd("notes.mine", {})])).toMatchObject([
      { status: "accepted", seq: 1 },
    ]);
  });

  it("rejects unknown commands, bad args and denied callers without failing the batch", async () => {
    const id = randomUUID();
    const results = await push("bob", "b", [
      cmd("notes.fly", {}),
      cmd("notes.create", { id }),
      cmd("notes.mine", {}),
      cmd("notes.create", { id, title: "still runs" }),
    ]);
    expect(results.map((r) => [r.status, "code" in r ? r.code : r.seq])).toEqual([
      ["rejected", "unknown_command"],
      ["rejected", "invalid_args"],
      ["rejected", "permission_denied"],
      ["accepted", 1],
    ]);
    expect(results[1]).toMatchObject({ message: "No title." });
  });

  it("passes a host app's own code through", async () => {
    const results = await push("ann", "a", [cmd("notes.rename", { id: randomUUID(), title: "" })]);
    expect(results).toMatchObject([{ status: "rejected", code: "not_found" }]);
  });

  it("runs each command in its own transaction: a failure writes nothing", async () => {
    const id = randomUUID();
    const results = await push("ann", "a", [cmd("notes.boom", { id })]);
    expect(results).toMatchObject([{ status: "rejected", code: "internal_error" }]);
    const page = await pull("ann", { scope: "a" });
    expect(page).toMatchObject({ seq: 0, rows: [] });
  });

  it("answers conflicted with the host's code when a handler throws a conflicted CommandError, writing nothing", async () => {
    const results = await push("ann", "a", [cmd("notes.taken", { id: randomUUID() })]);
    expect(results).toMatchObject([
      { status: "conflicted", code: "slot_taken", message: "Someone booked it first." },
    ]);
    const page = await pull("ann", { scope: "a" });
    expect(page).toMatchObject({ seq: 0, rows: [] });
  });

  it("conflicts on a stale base version, writes nothing and lists current versions", async () => {
    const id = await create("a");
    await push("ann", "a", [cmd("notes.rename", { id, title: "theirs" })]);
    const base_versions = [{ kind: "note", id, version: 1 }];
    const [receipt] = await push("ann", "a", [
      cmd("notes.rename", { id, title: "mine" }, { base_versions }),
    ]);
    expect(receipt).toMatchObject({
      status: "conflicted",
      code: "version_conflict",
      result: { current: [{ kind: "note", id, version: 2 }] },
    });
    const page = await pull("ann", { scope: "a" });
    expect(page).toMatchObject({ seq: 2, rows: [{ data: { title: "theirs" } }] });
  });

  it("accepts a matching base version, and last write wins without one", async () => {
    const id = await create("a");
    const [checked] = await push("ann", "a", [
      cmd(
        "notes.rename",
        { id, title: "v2" },
        { base_versions: [{ kind: "note", id, version: 1 }] },
      ),
    ]);
    expect(checked?.status).toBe("accepted");
    const [blind] = await push("ann", "a", [cmd("notes.rename", { id, title: "v3" })]);
    expect(blind?.status).toBe("accepted");
  });

  it("conflicts on a base version for a row that is gone", async () => {
    const id = await create("a");
    await push("ann", "a", [cmd("notes.delete", { id })]);
    const [receipt] = await push("ann", "a", [
      cmd(
        "notes.rename",
        { id, title: "x" },
        { base_versions: [{ kind: "note", id, version: 1 }] },
      ),
    ]);
    expect(receipt).toMatchObject({ status: "conflicted", code: "version_conflict" });
  });

  it("answers a replayed id with its first receipt, and runs nothing again", async () => {
    const id = randomUUID();
    const command = cmd("notes.create", { id, title: "once" });
    const first = await push("ann", "a", [command]);
    await create("a", "later");
    const again = await push("ann", "a", [command]);
    expect(again).toEqual(first);
    expect(runs).toBe(2);
    expect((await pull("ann", { scope: "a" })).seq).toBe(2);
  });

  it("keeps a committed command's receipt when telling a stream about it fails", async () => {
    const events = reader(await call("ann", "/stream?scope=a"));
    await events.event();
    // The next frame write fails, as on a stream whose client went away mid-write.
    const encode = TextEncoder.prototype.encode;
    vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (
      this: TextEncoder,
      text,
    ) {
      if (text?.startsWith("event:") || text?.startsWith(": ping"))
        throw new TypeError("stream closed");
      return encode.call(this, text);
    });
    const command = cmd("notes.create", { id: randomUUID(), title: "once" });
    const first = await push("ann", "a", [command]);
    expect(first).toMatchObject([{ status: "accepted", seq: 1 }]);
    expect(await push("ann", "a", [command])).toEqual(first);
    expect(runs).toBe(1);
    await expect(events.frame()).rejects.toThrow();
  });

  it("takes receipts back with a restore: older ones replay, later ones run again", async () => {
    const early = cmd("notes.create", { id: randomUUID(), title: "early" });
    const [earlyReceipt] = await push("ann", "a", [early]);
    const before = server.snapshot("a");
    const late = cmd("notes.create", { id: randomUUID(), title: "late" });
    await push("ann", "a", [late]);
    server.restore("a", before);
    expect(await push("ann", "a", [early])).toEqual([earlyReceipt]);
    expect(await push("ann", "a", [late])).toMatchObject([{ status: "accepted", seq: 2 }]);
    expect(runs).toBe(3);
    const page = await pull("ann", { scope: "a" });
    expect(page).toMatchObject({ epoch: "e2", seq: 2 });
    expect(page.rows.map((r) => r.data.title)).toEqual(["early", "late"]);
  });

  it("replays rejected receipts unchanged too", async () => {
    const command = cmd("notes.create", { id: randomUUID() });
    const first = await push("ann", "a", [command]);
    expect(
      await push("ann", "a", [{ ...command, args: { id: randomUUID(), title: "ok" } }]),
    ).toEqual(first);
  });

  it("rejects an id already used in another scope, revealing nothing about it", async () => {
    const command = cmd("notes.create", { id: randomUUID(), title: "in a" });
    await push("ann", "a", [command]);
    const [receipt] = await push("ann", "b", [command]);
    expect(receipt).toEqual({ id: command.id, status: "rejected", code: "command_id_in_use" });
    expect((await pull("ann", { scope: "b" })).seq).toBe(0);
  });

  it("answers 413 to more than 200 commands", async () => {
    const commands = Array.from({ length: 201 }, () => cmd("notes.mine", {}));
    await expectError(await rawPush("ann", { scope: "a", commands }), 413, "batch_too_large");
  });

  it("answers 413 to a body over 1 MiB, before reading it as JSON", async () => {
    const body = JSON.stringify({ scope: "a", commands: [] }).padEnd(1024 * 1024 + 1, " ");
    await expectError(await call("ann", "/push", { method: "POST", body }), 413, "batch_too_large");
  });

  it("takes a lone command whose push is exactly 1 MiB, and 413s one byte more", async () => {
    // The client's command_too_large check measures the same body: the command pushed alone.
    const lone = (size: number) => {
      const body = (title: string) =>
        JSON.stringify({
          scope: "a",
          commands: [cmd("notes.create", { id: randomUUID(), title })],
        });
      return body("x".repeat(size - Buffer.byteLength(body(""))));
    };
    const fits = lone(MAX_PUSH_BYTES);
    expect(Buffer.byteLength(fits)).toBe(1024 * 1024);
    const [receipt] = (
      (await (await call("ann", "/push", { method: "POST", body: fits })).json()) as PushResponse
    ).results;
    expect(receipt?.status).toBe("accepted");
    await expectError(
      await call("ann", "/push", { method: "POST", body: lone(MAX_PUSH_BYTES + 1) }),
      413,
      "batch_too_large",
    );
  });

  it("rejects every command with permission_denied when the caller may read but not write", async () => {
    const first = cmd("notes.create", { id: randomUUID(), title: "mine" });
    const results = await push("cat", "b", [first, cmd("notes.mine", {})]);
    const denied = { status: "rejected", code: "permission_denied" };
    expect(results).toMatchObject([denied, denied]);
    expect(runs).toBe(0);
    expect((await pull("cat", { scope: "b" })).seq).toBe(0);
  });

  it("runs a denied command once the caller may write, as nothing ran before", async () => {
    const command = cmd("notes.create", { id: randomUUID(), title: "later" });
    expect((await push("cat", "b", [command]))[0]?.status).toBe("rejected");
    WRITES.cat = ["b"];
    try {
      expect((await push("cat", "b", [command]))[0]?.status).toBe("accepted");
    } finally {
      delete WRITES.cat;
    }
  });

  it("asks the write hook with the caller and the scope", async () => {
    const canWrite = vi.fn(() => true);
    server = createReferenceServer({
      authenticate: () => "ann",
      canRead: () => true,
      canWrite,
      commands: {},
    });
    await rawPush("ann", { scope: "b", commands: [cmd("notes.mine", {})] });
    expect(canWrite).toHaveBeenCalledWith("ann", "b");
  });

  it("replays a command's first receipt after write access is gone", async () => {
    const command = cmd("notes.create", { id: randomUUID(), title: "kept" });
    const [first] = await push("ann", "a", [command]);
    WRITES.ann = [];
    try {
      expect(await push("ann", "a", [command])).toEqual([first]);
    } finally {
      WRITES.ann = ["a", "b"];
    }
  });

  it("answers 400 to a malformed body", async () => {
    await expectError(
      await call("ann", "/push", { method: "POST", body: "{" }),
      400,
      "invalid_request",
    );
    await expectError(await rawPush("ann", { scope: "a", commands: [] }), 400, "invalid_request");
    await expectError(
      await rawPush("ann", { scope: "a", commands: [{ ...cmd("notes.mine", {}), id: "42" }] }),
      400,
      "invalid_request",
    );
  });

  it("answers 401 without a user and 403 for a scope the caller may not read", async () => {
    const body = { scope: "a", commands: [cmd("notes.mine", {})] };
    await expectError(await rawPush(null, body), 401, "unauthenticated");
    await expectError(await rawPush("bob", body), 403, "scope_forbidden");
  });
});

// Reads `event: seq` frames off a stream; skips `: ping` comments unless asked.
function reader(res: Response) {
  const body = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frame = async () => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return text;
      }
      const { value, done } = await body.read();
      if (done) throw new Error("stream ended");
      buffer += decoder.decode(value, { stream: true });
    }
  };
  return {
    frame,
    async event() {
      for (;;) {
        const text = await frame();
        if (text.startsWith(":")) continue;
        const [event, data] = text.split("\n");
        expect(event).toBe("event: seq");
        return valid("StreamEvent", JSON.parse(data!.replace(/^data: /, ""))) as StreamEvent;
      }
    },
    close: () => body.cancel(),
  };
}

describe("per-row visibility", () => {
  const ids = (refs: { id: string }[]) => refs.map((r) => r.id);

  it("asks the visibility hook with the caller, the scope and the row", async () => {
    const canSee = vi.fn(() => true);
    server = createReferenceServer({
      authenticate: () => "ann",
      canRead: () => true,
      canWrite: () => true,
      canSee,
      commands: { "notes.create": (tx, args) => tx.put("note", args.id as string, { title: "t" }) },
    });
    const id = randomUUID();
    await push("ann", "a", [cmd("notes.create", { id })]);
    await pull("ann", { scope: "a" });
    expect(canSee).toHaveBeenCalledWith("ann", "a", {
      kind: "note",
      id,
      version: 1,
      data: { title: "t" },
    });
  });

  it("pulls only the rows the caller may see, and nothing about the others", async () => {
    const open = await create("b", "open");
    const secret = randomUUID();
    hidden.add(`cat:${secret}`);
    await push("ann", "b", [cmd("notes.create", { id: secret, title: "secret" })]);
    const cats = await pull("cat", { scope: "b" });
    expect(ids(cats.rows)).toEqual([open]);
    expect(cats.deleted).toEqual([]);
    // seq is the scope's: the caller skips what it may not see.
    expect(cats.seq).toBe(2);
    expect(ids((await pull("bob", { scope: "b" })).rows)).toEqual([open, secret]);
  });

  it("sends a tombstone for a deleted row only to callers who could see it last", async () => {
    const secret = await create("b", "secret");
    const open = await create("b", "open");
    hidden.add(`cat:${secret}`);
    await push("ann", "b", [
      cmd("notes.delete", { id: secret }),
      cmd("notes.delete", { id: open }),
    ]);
    expect(ids((await pull("cat", { scope: "b", since: 2, epoch: "e1" })).deleted)).toEqual([open]);
    expect(ids((await pull("bob", { scope: "b", since: 2, epoch: "e1" })).deleted)).toEqual([
      secret,
      open,
    ]);
  });

  it("turns a revoke into a tombstone for that caller alone, with no reset", async () => {
    const id = await create("b");
    const [receipt] = await push("ann", "b", [cmd("notes.hide_from", { id, user: "cat" })]);
    expect(receipt).toMatchObject({ status: "accepted", seq: 2 });
    const cats = await pull("cat", { scope: "b", since: 1, epoch: "e1" });
    expect(cats).toMatchObject({ seq: 2, epoch: "e1", reset: false, rows: [] });
    expect(cats.deleted).toEqual([{ kind: "note", id, version: 1 }]);
    const bobs = await pull("bob", { scope: "b", since: 1, epoch: "e1" });
    expect(bobs).toMatchObject({ seq: 2, rows: [], deleted: [] });
  });

  it("sends no tombstone from a visibility entry to a caller starting from nothing", async () => {
    const id = await create("b");
    await push("ann", "b", [cmd("notes.hide_from", { id, user: "cat" })]);
    expect(await pull("cat", { scope: "b" })).toMatchObject({ seq: 2, rows: [], deleted: [] });
    // Nor on a later page of that bootstrap: the row came after the caller's since.
    const late = randomUUID();
    await push("ann", "b", [cmd("notes.create", { id: late, title: "late" })]);
    await push("ann", "b", [cmd("notes.hide_from", { id: late, user: "cat" })]);
    expect((await pull("cat", { scope: "b", since: 2, epoch: "e1" })).deleted).toEqual([]);
  });

  it("lets a command denied on an unseen row run once the caller may see it", async () => {
    const id = await create("b", "bob's only");
    hidden.add(`ann:${id}`);
    const rename = cmd("notes.rename", { id, title: "ann's now" });
    expect((await push("ann", "b", [rename]))[0]?.status).toBe("rejected");
    hidden.delete(`ann:${id}`);
    expect((await push("ann", "b", [rename]))[0]?.status).toBe("accepted");
  });

  it("brings a row back to a caller once the host grants it, outside any command", async () => {
    const id = await create("b");
    hidden.add(`cat:${id}`);
    expect((await pull("cat", { scope: "b" })).rows).toEqual([]);
    hidden.delete(`cat:${id}`);
    server.visibilityChanged("b", "cat", [{ kind: "note", id }]);
    const cats = await pull("cat", { scope: "b", since: 1, epoch: "e1" });
    expect(cats).toMatchObject({ seq: 2, reset: false, deleted: [] });
    expect(ids(cats.rows)).toEqual([id]);
    expect((await pull("bob", { scope: "b", since: 1, epoch: "e1" })).rows).toEqual([]);
  });

  it("logs no visibility entry for a row that does not exist", async () => {
    server.visibilityChanged("b", "cat", [{ kind: "note", id: randomUUID() }]);
    expect((await pull("cat", { scope: "b" })).seq).toBe(0);
  });

  it("pokes every stream of the scope on a visibility entry, with nothing but the position", async () => {
    const id = await create("b");
    const events = reader(await call("bob", "/stream?scope=b"));
    expect(await events.event()).toEqual({ scope: "b", seq: 1, epoch: "e1" });
    server.visibilityChanged("b", "cat", [{ kind: "note", id }]);
    expect(await events.event()).toEqual({ scope: "b", seq: 2, epoch: "e1" });
    await events.close();
  });

  it("rejects a command on a row the caller can't see with permission_denied, revealing nothing", async () => {
    const id = await create("b", "bob's only");
    hidden.add(`ann:${id}`);
    const tries = [
      cmd("notes.rename", { id, title: "mine now" }),
      cmd(
        "notes.rename",
        { id, title: "mine now" },
        { base_versions: [{ kind: "note", id, version: 1 }] },
      ),
      cmd(
        "notes.rename",
        { id, title: "mine now" },
        { base_versions: [{ kind: "note", id, version: 9 }] },
      ),
      cmd("notes.create", { id, title: "overwrite" }),
      cmd("notes.delete", { id }),
    ];
    for (const [i, r] of (await push("ann", "b", tries)).entries())
      expect(r).toEqual({ id: tries[i]!.id, status: "rejected", code: "permission_denied" });
    const page = await pull("bob", { scope: "b" });
    expect(page.seq).toBe(1);
    expect(page.rows[0]!.data).toEqual({ title: "bob's only" });
  });

  it("lets a command write a row it made, whoever may see it", async () => {
    const id = randomUUID();
    hidden.add(`ann:${id}`);
    const [r] = await push("ann", "b", [cmd("notes.create", { id, title: "for bob" })]);
    expect(r?.status).toBe("accepted");
  });
});

describe("partial sync", () => {
  const ids = (refs: { id: string }[]) => refs.map((r) => r.id).sort();
  const rawFetch = (user: string, body: unknown) =>
    call(user, "/fetch", { method: "POST", body: JSON.stringify(body) });

  it("reads comma lists of kinds and windows, a kind named whole winning over its windows", async () => {
    const short = await create("a", "rope");
    const long = await create("a", "a long title");
    expect(ids((await pull("ann", { scope: "a", windows: "note.short" })).rows)).toEqual([short]);
    const both = await pull("ann", { scope: "a", kinds: "task,note", windows: "note.short" });
    expect(ids(both.rows)).toEqual([short, long].sort());
    const none = await pull("ann", { scope: "a", kinds: "" });
    expect(none.rows).toEqual([]);
    expect(none.seq).toBe(2);
  });

  it("answers 400 to a window the server does not offer", async () => {
    await expectError(await call("ann", "/pull?scope=a&windows=note.nope"), 400, "invalid_request");
    await expectError(
      await call("ann", "/pull?scope=a&windows=task.short"),
      400,
      "invalid_request",
    );
    await expectError(await call("ann", "/pull?scope=a&windows=short"), 400, "invalid_request");
  });

  it("sends no tombstone for a row out of every window that was never logged before since", async () => {
    const id = randomUUID();
    await push("ann", "a", [cmd("notes.create", { id, title: "a long title" })]);
    const page = await pull("ann", { scope: "a", since: 0, windows: "note.short" });
    expect(page.deleted).toEqual([]);
    await push("ann", "a", [cmd("notes.rename", { id, title: "still too long" })]);
    const later = await pull("ann", {
      scope: "a",
      since: 1,
      epoch: page.epoch,
      windows: "note.short",
    });
    expect(ids(later.deleted)).toEqual([id]);
  });

  it("fetches by id and by field, each row once, at the scope's position", async () => {
    const one = await create("b", "same");
    const two = await create("b", "same");
    hidden.add(`cat:${two}`);
    const res = await rawFetch("cat", {
      scope: "b",
      keys: [
        { kind: "note", id: one },
        { kind: "note", field: "title", value: "same" },
        { kind: "task", id: one },
      ],
    });
    const body = valid("FetchResponse", await res.json()) as {
      rows: { id: string }[];
      seq: number;
    };
    expect(ids(body.rows)).toEqual([one]);
    expect(body.seq).toBe(2);
  });

  it("answers fetch errors like pull's", async () => {
    const key = { kind: "note", id: randomUUID() };
    await expectError(await rawFetch("bob", { scope: "a", keys: [key] }), 403, "scope_forbidden");
    await expectError(await rawFetch("ann", { scope: "a", keys: [] }), 400, "invalid_request");
    const many = Array.from({ length: 101 }, () => key);
    await expectError(await rawFetch("ann", { scope: "a", keys: many }), 400, "invalid_request");
    await expectError(
      await call(null, "/fetch", { method: "POST", body: "{}" }),
      401,
      "unauthenticated",
    );
  });
});

describe("compaction", () => {
  const ids = (refs: { id: string }[]) => refs.map((r) => r.id);
  /** Every page of a pull from 0, by `limit`: the ids each page named. */
  async function pages(user: string, scope: string, limit: number) {
    const named: string[][] = [];
    let page = await pull(user, { scope, limit });
    for (;;) {
      named.push([...ids(page.rows), ...ids(page.deleted)]);
      if (!page.has_more) return named;
      page = await pull(user, { scope, since: page.seq, epoch: page.epoch, limit });
    }
  }

  it("moves a row's one entry to its latest change, so a bootstrap names it once", async () => {
    const busy = await create("a", "v1");
    const quiet = await create("a", "quiet");
    for (const title of ["v2", "v3", "v4"])
      await push("ann", "a", [cmd("notes.rename", { id: busy, title })]);
    expect(await pages("ann", "a", 1)).toEqual([[quiet], [busy]]);
    expect(await pull("ann", { scope: "a", since: 2, epoch: "e1" })).toMatchObject({
      seq: 5,
      rows: [{ id: busy, version: 4 }],
    });
  });

  it("moves a deleted row's entry to its tombstone, so a client behind still gets the delete", async () => {
    const doomed = await create("a", "doomed");
    const kept = await create("a", "kept");
    await push("ann", "a", [cmd("notes.delete", { id: doomed })]);
    await push("ann", "a", [cmd("notes.rename", { id: kept, title: "kept, renamed" })]);
    const behind = await pull("ann", { scope: "a", since: 2, epoch: "e1" });
    expect(behind.deleted).toEqual([{ kind: "note", id: doomed, version: 2 }]);
    expect(ids(behind.rows)).toEqual([kept]);
    expect(await pages("ann", "a", 1)).toEqual([[doomed], [kept]]);
  });

  it("keeps a visibility entry when its row's entry moves on", async () => {
    const id = await create("b");
    await push("ann", "b", [cmd("notes.hide_from", { id, user: "cat" })]);
    await push("ann", "b", [cmd("notes.rename", { id, title: "renamed after" })]);
    // The row was logged at or before cat's since, though its entry now sits after it.
    expect(ids((await pull("cat", { scope: "b", since: 1, epoch: "e1" })).deleted)).toEqual([id]);
    expect((await pull("cat", { scope: "b" })).deleted).toEqual([]);
  });

  it("logs a deleted then re-created row as new, so a reader that never held it gets no tombstone when it is hidden", async () => {
    const id = await create("b"); // seq 1
    await push("ann", "b", [cmd("notes.delete", { id })]); // seq 2
    expect(await pull("cat", { scope: "b", since: 2, epoch: "e1" })).toMatchObject({ rows: [] });
    await push("ann", "b", [cmd("notes.create", { id, title: "again" })]); // seq 3
    await push("ann", "b", [cmd("notes.hide_from", { id, user: "cat" })]); // seq 4
    expect(await pull("cat", { scope: "b", since: 2, epoch: "e1" })).toMatchObject({
      rows: [],
      deleted: [],
    });
  });

  it("takes a re-created row's first seq from its own entry, not an older user's visibility entry", async () => {
    const id = await create("b"); // seq 1
    await push("ann", "b", [cmd("notes.hide_from", { id, user: "bob" })]); // seq 2
    await push("ann", "b", [cmd("notes.delete", { id })]); // seq 3
    await push("ann", "b", [cmd("notes.create", { id, title: "again" })]); // seq 4
    await push("ann", "b", [cmd("notes.hide_from", { id, user: "cat" })]); // seq 5
    expect(await pull("cat", { scope: "b", since: 3, epoch: "e1" })).toMatchObject({
      rows: [],
      deleted: [],
    });
  });

  it("forgets a pruned tombstone's row", async () => {
    const id = await create("a");
    await push("ann", "a", [cmd("notes.delete", { id })]);
    server.pruneTombstones("a");
    expect(server.snapshot("a").rows.size).toBe(0);
  });

  it("prunes tombstones and visibility entries, resetting a client older than the last one pruned", async () => {
    const live = await create("b", "live");
    const doomed = await create("b", "doomed");
    const hid = await create("b", "hidden");
    await push("ann", "b", [cmd("notes.delete", { id: doomed })]); // seq 4
    await push("ann", "b", [cmd("notes.hide_from", { id: hid, user: "cat" })]); // seq 5
    await push("ann", "b", [cmd("notes.rename", { id: live, title: "live, renamed" })]); // seq 6
    server.pruneTombstones("b");
    expect(await pages("bob", "b", 1)).toEqual([[hid], [live]]);
    for (const since of [1, 4])
      expect(await pull("cat", { scope: "b", since, epoch: "e1" })).toMatchObject({ reset: true });
    // At or past the last pruned entry, nothing was missed: it gets only what it lacks, though
    // the prune moved every kept entry past it.
    expect(await pull("cat", { scope: "b", since: 5, epoch: "e1" })).toMatchObject({
      reset: false,
      seq: 8,
      rows: [{ id: live }],
    });
    expect(await pull("bob", { scope: "b", since: 6, epoch: "e1" })).toMatchObject({
      seq: 8,
      rows: [],
      deleted: [],
    });
  });

  it("sends a client from before a prune only what it lacks, however it pages", async () => {
    const notes: string[] = [];
    for (let i = 0; i < 4; i++) notes.push(await create("a", `n${i}`));
    server.pruneTombstones("a");
    // Every page, from `since`, by twos: the ids they named.
    const catchUp = async (since: number) => {
      const got: string[] = [];
      let page = await pull("ann", { scope: "a", since, epoch: "e1", limit: 2 });
      for (;;) {
        expect(page.reset).toBe(false);
        got.push(...page.rows.map((r) => r.id));
        if (!page.has_more) return got;
        page = await pull("ann", { scope: "a", since: page.seq, epoch: "e1", limit: 2 });
      }
    };
    expect(await catchUp(4)).toEqual([]);
    expect(await catchUp(1)).toEqual(notes.slice(1));
    expect(await catchUp(0)).toEqual(notes);
  });

  it("leaves the log alone when a prune finds nothing, so a client from before an earlier one still gets nothing again", async () => {
    const notes = [await create("a", "n0"), await create("a", "n1"), await create("a", "doomed")];
    await push("ann", "a", [cmd("notes.delete", { id: notes[2] })]); // seq 4
    server.pruneTombstones("a");
    const seq = server.snapshot("a").seq;
    server.pruneTombstones("a");
    expect(server.snapshot("a").seq).toBe(seq);
    expect(await pull("ann", { scope: "a", since: 4, epoch: "e1" })).toMatchObject({
      reset: false,
      rows: [],
    });
  });

  it("names a row hidden after a prune only to a cursor that held it", async () => {
    const first = await create("b", "first");
    const second = await create("b", "second");
    const doomed = await create("b", "doomed");
    await push("ann", "b", [cmd("notes.delete", { id: doomed })]); // seq 4
    server.pruneTombstones("b");
    // A bootstrap after the prune, one page in: it holds `first`, not `second`.
    const page = await pull("cat", { scope: "b", limit: 1 });
    expect(ids(page.rows)).toEqual([first]);
    await push("ann", "b", [cmd("notes.hide_from", { id: second, user: "cat" })]);
    expect(await pull("cat", { scope: "b", since: page.seq, epoch: "e1" })).toMatchObject({
      rows: [],
      deleted: [],
    });
    // A client from before the prune held it, so it gets the tombstone.
    expect(ids((await pull("cat", { scope: "b", since: 4, epoch: "e1" })).deleted)).toEqual([
      second,
    ]);
  });

  it("answers the scope's seq once nothing is left past since, though the last entry was pruned", async () => {
    const id = await create("a");
    const [receipt] = await push("ann", "a", [cmd("notes.delete", { id })]);
    server.pruneTombstones("a");
    expect(await pull("ann", { scope: "a" })).toMatchObject({
      seq: 2,
      has_more: false,
      deleted: [],
    });
    // A client at the delete's receipt reaches it, so it can drop the accepted command.
    expect(receipt).toMatchObject({ seq: 2 });
    expect(await pull("ann", { scope: "a", since: 2, epoch: "e1" })).toMatchObject({
      seq: 2,
      reset: false,
      has_more: false,
    });
  });

  it("takes the horizon back with a restore", async () => {
    const id = await create("a");
    const before = server.snapshot("a");
    await push("ann", "a", [cmd("notes.delete", { id })]);
    server.pruneTombstones("a");
    server.restore("a", before, { keepEpoch: true });
    expect(await pull("ann", { scope: "a", since: 1, epoch: "e1" })).toMatchObject({
      reset: false,
    });
  });
});

describe("stream", () => {
  it("sends one event per scope when it opens", async () => {
    await create("a");
    const res = await call("ann", "/stream?scope=a&scope=b");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const events = reader(res);
    expect(await events.event()).toEqual({ scope: "a", seq: 1, epoch: "e1" });
    expect(await events.event()).toEqual({ scope: "b", seq: 0, epoch: "e1" });
    await events.close();
  });

  it("sends an event each time a scope's seq or epoch moves", async () => {
    const events = reader(await call("ann", "/stream?scope=a"));
    await events.event();
    await create("a");
    expect(await events.event()).toEqual({ scope: "a", seq: 1, epoch: "e1" });
    server.bumpEpoch("a");
    expect(await events.event()).toEqual({ scope: "a", seq: 1, epoch: "e2" });
    const before = server.snapshot("a");
    await create("a");
    await events.event();
    server.restore("a", before);
    expect(await events.event()).toEqual({ scope: "a", seq: 1, epoch: "e3" });
    await events.close();
  });

  it("says nothing about scopes it was not asked for", async () => {
    const events = reader(await call("ann", "/stream?scope=a"));
    await events.event();
    await create("b");
    await create("a");
    expect((await events.event()).scope).toBe("a");
    await events.close();
  });

  describe("with fake timers", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("pings at least every 30 seconds", async () => {
      const events = reader(await call("ann", "/stream?scope=a"));
      await events.event();
      vi.advanceTimersByTime(30_000);
      expect(await events.frame()).toBe(": ping");
      await events.close();
    });

    it("stops pinging a stream it dropped after a failed write", async () => {
      const events = reader(await call("ann", "/stream?scope=a"));
      await events.event();
      const encode = TextEncoder.prototype.encode;
      vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (
        this: TextEncoder,
        text,
      ) {
        if (text?.startsWith("event:") || text?.startsWith(": ping"))
          throw new TypeError("stream closed");
        return encode.call(this, text);
      });
      await create("a");
      expect(vi.getTimerCount()).toBe(0);
      expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
      // The response ends too, so the client sees the stream is down and polls.
      await expect(events.frame()).rejects.toThrow();
    });

    it("stops pinging when the client cancels the stream", async () => {
      const events = reader(await call("ann", "/stream?scope=a"));
      await events.event();
      await events.close();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("answers 400 without a scope, 401 without a user, 403 for an unreadable scope", async () => {
    await expectError(await call("ann", "/stream"), 400, "invalid_request");
    await expectError(await call(null, "/stream?scope=b"), 401, "unauthenticated");
    await expectError(await call("bob", "/stream?scope=b&scope=a"), 403, "scope_forbidden");
  });
});

describe("errors", () => {
  it("answers 500 internal_error with an ErrorResponse when a host hook throws", async () => {
    server = createReferenceServer({
      authenticate: () => "ann",
      canRead: () => {
        throw new Error("database down");
      },
      canWrite: () => true,
      commands: {},
    });
    await expectError(await call("ann", "/pull?scope=a"), 500, "internal_error");
    await expectError(
      await rawPush("ann", { scope: "a", commands: [cmd("notes.create", {})] }),
      500,
      "internal_error",
    );
  });
});

describe("routes", () => {
  it("answers 404 to anything else", async () => {
    expect((await call("ann", "/nope")).status).toBe(404);
    expect((await call("ann", "/pull?scope=a", { method: "POST" })).status).toBe(404);
  });
});

describe("listen", () => {
  it("serves pull, push and stream on a port", async () => {
    const http = await server.listen(0);
    try {
      const auth = { authorization: "Bearer ann" };
      const pushed = await fetch(`${http.url}/push`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          scope: "a",
          commands: [cmd("notes.create", { id: randomUUID(), title: "x" })],
        }),
      });
      expect(pushed.status).toBe(200);
      const pulled = await fetch(`${http.url}/pull?scope=a`, { headers: auth });
      expect(await pulled.json()).toMatchObject({ seq: 1, rows: [{ data: { title: "x" } }] });
      const events = reader(await fetch(`${http.url}/stream?scope=a`, { headers: auth }));
      expect(await events.event()).toEqual({ scope: "a", seq: 1, epoch: "e1" });
      await events.close();
    } finally {
      await http.close();
    }
  });

  it("answers 413 on a port to a body over 1 MiB", async () => {
    const http = await server.listen(0);
    try {
      const res = await fetch(`${http.url}/push`, {
        method: "POST",
        headers: { authorization: "Bearer ann" },
        body: "x".repeat(8 * 1024 * 1024),
      });
      await expectError(res, 413, "batch_too_large");
    } finally {
      await http.close();
    }
  });

  it("survives a client that aborts mid-upload", async () => {
    const http = await server.listen(0);
    try {
      const { request } = await import("node:http");
      const req = request(`${http.url}/push`, {
        method: "POST",
        headers: { "content-length": 1000 },
      });
      req.on("error", () => {});
      const arrived = new Promise<import("node:http").IncomingMessage>((r) =>
        httpServers.at(-1)!.once("request", r),
      );
      req.write("{");
      const incoming = await arrived;
      const aborted = new Promise((r) => incoming.once("close", r));
      req.destroy();
      await aborted;
      const res = await fetch(`${http.url}/pull?scope=a`, {
        headers: { authorization: "Bearer ann" },
      });
      expect(res.status).toBe(200);
    } finally {
      await http.close();
    }
  });
});
