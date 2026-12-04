// skiff's test/db/tideline.test.ts in e2e/skiff.test.ts's scratch copy: the notes sync through the
// route `tideline init` wrote, on the migration `db:generate` made from its schema line.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthedUser } from "@/lib/auth/session";
import { GET, POST } from "@/app/api/tideline/[...path]/route";
import { createSync } from "@/lib/tideline/server";
import { closeTestDb, makeUser, testDb } from "./helpers";

afterAll(closeTestDb);

describe("tideline init on skiff", () => {
  it("the route answers 401 to nobody", async () => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    const res = await GET(new Request("http://app.test/api/tideline/pull?scope=x"));
    expect(res.status).toBe(401);
    expect(POST).toBeTypeOf("function");
  });

  it("a note pushed comes back on pull, its delete as a tombstone, and only to its owner", async () => {
    const db = testDb();
    const a = await makeUser(db, "a");
    const b = await makeUser(db, "b");
    const users: Record<string, AuthedUser> = { [a.id]: a, [b.id]: b };
    const sync = createSync(db, async (req) => users[req.headers.get("x-user") ?? ""] ?? null);
    const call = (as: string, path: string, body?: unknown) =>
      (body ? sync.POST : sync.GET)(
        new Request(`http://app.test/api/tideline${path}`, {
          method: body ? "POST" : "GET",
          headers: { "x-user": as, "content-type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        }),
      );
    const push = async (name: string, args: object) => {
      const res = await call(a.id, "/push", {
        scope: a.id,
        commands: [{ id: randomUUID(), name, args }],
      });
      expect(res.status).toBe(200);
      return (await res.json()).results[0];
    };
    const pull = async () => (await call(a.id, `/pull?scope=${a.id}`)).json();

    const id = randomUUID();
    expect(await push("notes.create", { id, title: "Synced" })).toMatchObject({
      status: "accepted",
    });
    expect((await pull()).rows).toContainEqual(
      expect.objectContaining({
        kind: "note",
        id,
        data: expect.objectContaining({ title: "Synced" }),
      }),
    );
    expect(await push("notes.delete", { id })).toMatchObject({ status: "accepted" });
    const after = await pull();
    expect(after.rows).toEqual([]);
    expect(after.deleted).toContainEqual(expect.objectContaining({ id }));
    expect((await call(b.id, `/pull?scope=${a.id}`)).status).toBe(403);
  });
});
