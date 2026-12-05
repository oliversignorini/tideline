// The conformance suite (D15): drives any adapter over HTTP, black-box. Contract: docs/protocol.md, "Conformance".
import { Ajv2020 } from "ajv/dist/2020.js";

import type {
  Command,
  ErrorResponse,
  FetchKey,
  FetchResponse,
  PullResponse,
  Receipt,
  RowRef,
  StreamEvent,
} from "./index.ts";
import {
  MAX_FETCH_KEYS,
  MAX_PULL_LIMIT,
  MAX_PUSH_BYTES,
  MAX_PUSH_COMMANDS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  schema,
} from "./index.ts";

export interface ConformanceOptions {
  /** Defaults to the global fetch; tests pass a server's handler. */
  fetch?: typeof fetch;
  /** `authorization` header values for the users. */
  authA?: string;
  authB?: string;
  /** Reads both scopes and may write neither. */
  authReader?: string;
  /** A second user who reads and writes scopeA, so two writers of one scope can see different rows. */
  authA2?: string;
  /** User A reads and writes scopeA, not scopeB; user B reads and writes scopeB, not scopeA. */
  scopeA?: string;
  scopeB?: string;
  /** How long to wait for a stream event. */
  streamTimeoutMs?: number;
  /** Checks not to run, by name: for an adapter that does not implement them yet. Listed by the CLI. */
  skip?: string[];
  /** The demo has `notes.rename_pair`: also run the checks for commands over several requests. */
  severalRequests?: boolean;
}

/** The per-row visibility checks (#48), for an adapter that skips them until it has the hook. */
export const VISIBILITY_CHECKS = [
  "filtered pull",
  "revoked row",
  "granted row",
  "unseen row write",
];

/** The partial sync checks (#50), for an adapter that skips them until it has windows and fetch. */
export const PARTIAL_CHECKS = [
  "windowed bootstrap",
  "entering a window",
  "leaving a window",
  "on-demand fetch",
  "unasked kind",
];

/**
 * The compacted log checks (#52), for an adapter that skips them until its log holds one entry per
 * row and its demo has `notes.prune_tombstones`.
 */
export const COMPACTION_CHECKS = ["compacted bootstrap", "re-created row", "tombstone horizon"];

export interface CheckResult {
  name: string;
  ok: boolean;
  error?: string;
}

const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(schema);
function valid<T>(def: string, value: unknown): T {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${def}`)!;
  if (!check(value)) throw new Error(`not a valid ${def}: ${ajv.errorsText(check.errors)}`);
  return value as T;
}

function expect(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const uuid = () => crypto.randomUUID();
/** Pages of MAX_PULL_LIMIT before a pull that keeps saying has_more counts as a hang. */
const MAX_PAGES = 1000;

export async function runConformance(
  baseUrl: string,
  options: ConformanceOptions = {},
): Promise<CheckResult[]> {
  const {
    fetch: doFetch = fetch,
    authA = "Bearer ann",
    authB = "Bearer bob",
    authReader = "Bearer cat",
    authA2 = "Bearer dan",
    scopeA = "a",
    scopeB = "b",
    streamTimeoutMs = 5000,
    skip = [],
    severalRequests = false,
  } = options;
  const base = baseUrl.replace(/\/$/, "");

  const client = (auth: string | null) => {
    /** `version`: the protocol header's value, or null to leave it out. */
    const call = (
      path: string,
      init: RequestInit = {},
      version: string | null = `${PROTOCOL_VERSION}`,
    ) =>
      doFetch(`${base}${path}`, {
        ...init,
        headers: {
          ...(auth && { authorization: auth }),
          ...(version !== null && { [PROTOCOL_HEADER]: version }),
          "content-type": "application/json",
        },
      });
    const pullRaw = (scope: string, q: Record<string, string | number> = {}) =>
      call(`/pull?${new URLSearchParams({ scope, ...q } as Record<string, string>)}`);
    const pushRaw = (scope: string, commands: Command[]) =>
      call("/push", { method: "POST", body: JSON.stringify({ scope, commands }) });
    return {
      call,
      pullRaw,
      pushRaw,
      async pull(scope: string, q: Record<string, string | number> = {}) {
        const res = await pullRaw(scope, q);
        expect(res.status === 200, `pull ${JSON.stringify(q)} answered ${res.status}`);
        return valid<PullResponse>("PullResponse", await res.json());
      },
      async fetch(scope: string, keys: FetchKey[]) {
        const res = await call("/fetch", { method: "POST", body: JSON.stringify({ scope, keys }) });
        expect(res.status === 200, `fetch answered ${res.status}`);
        return valid<FetchResponse>("FetchResponse", await res.json());
      },
      async push(scope: string, commands: Command[]) {
        const res = await pushRaw(scope, commands);
        expect(res.status === 200, `push answered ${res.status}`);
        const { results } = valid<{ results: Receipt[] }>("PushResponse", await res.json());
        expect(results.length === commands.length, "push must answer one receipt per command");
        results.forEach((r, i) =>
          expect(r.id === commands[i]!.id, "receipts must come back in the commands' order"),
        );
        return results;
      },
    };
  };
  const a = client(authA);
  const b = client(authB);
  const reader = client(authReader);
  const a2 = client(authA2);

  const create = (title: string, priv = false): Command => ({
    id: uuid(),
    name: "notes.create",
    args: { id: uuid(), title, ...(priv && { private: true }) },
  });
  const createDone = (title: string): Command => {
    const c = create(title);
    return { ...c, args: { ...c.args, done: true } };
  };
  const setDone = (id: string, done: boolean): Command => ({
    id: uuid(),
    name: "notes.set_done",
    args: { id, done },
  });
  /** A partial pull of the demo's one window. */
  const OPEN = { windows: "note.open" };
  const hide = (id: string): Command => ({ id: uuid(), name: "notes.hide", args: { id } });
  const show = (id: string): Command => ({ id: uuid(), name: "notes.show", args: { id } });
  const rename = (id: string, title: string, base_versions?: RowRef[]): Command => ({
    id: uuid(),
    name: "notes.rename",
    args: { id, title },
    ...(base_versions && { base_versions }),
  });
  const del = (id: string): Command => ({ id: uuid(), name: "notes.delete", args: { id } });
  const noteId = (c: Command) => c.args.id as string;
  const accepted = (r: Receipt | undefined) => {
    expect(r?.status === "accepted", `expected accepted, got ${JSON.stringify(r)}`);
    return r as Extract<Receipt, { status: "accepted" }>;
  };
  /** Pushes commands that must all be accepted. */
  const commit = async (scope: string, ...commands: Command[]) =>
    (await (scope === scopeA ? a : b).push(scope, commands)).map(accepted);
  const epochOf = async (scope: string) =>
    (await (scope === scopeA ? a : b).pull(scope, { limit: 1 })).epoch;
  const ids = (refs: RowRef[]) => refs.map((r) => r.id);
  /** Every page of a scope after `since`, as one: the rows and tombstones it named. */
  async function drain(
    c: ReturnType<typeof client>,
    scope: string,
    since: number,
    epoch: string,
    partial: Record<string, string> = {},
  ) {
    const all = { seq: since, rows: [] as string[], deleted: [] as string[] };
    for (let pages = 1; ; pages++) {
      expect(pages <= MAX_PAGES, `still has_more after ${MAX_PAGES} pages`);
      const q = { since: all.seq, epoch, limit: MAX_PULL_LIMIT, ...partial };
      const page = await c.pull(scope, q);
      expect(!page.reset, "a pull in the current epoch must not reset");
      all.seq = page.seq;
      all.rows.push(...ids(page.rows));
      all.deleted.push(...ids(page.deleted));
      if (!page.has_more) return all;
    }
  }

  async function expectError(res: Response, status: number, code: string) {
    if (res.status !== status) await res.body?.cancel();
    expect(res.status === status, `expected ${status} ${code}, got ${res.status}`);
    const body = valid<ErrorResponse>("ErrorResponse", await res.json());
    expect(body.error.code === code, `expected ${code}, got ${body.error.code}`);
    return body.error;
  }

  const checks: [string, () => Promise<void>][] = [
    [
      "ordering",
      async () => {
        const epoch = await epochOf(scopeA);
        const made = [create("one"), create("two"), create("three")];
        const receipts = await commit(scopeA, ...made);
        receipts.reduce((prev, r) => {
          expect(r.seq > prev, "each accepted command must move seq past the one before it");
          return r.seq;
        }, 0);
        // Commands run in order: the rename only works if the create before it ran.
        const fresh = create("draft");
        await commit(scopeA, fresh, rename(noteId(fresh), "final"));
        const page = await a.pull(scopeA, { since: receipts[0]!.seq - 1, epoch });
        expect(!page.reset, "a pull in the current epoch must not reset");
        for (const c of made)
          expect(ids(page.rows).includes(noteId(c)), "a pull must carry every committed row");
        const note = page.rows.find((r) => r.id === noteId(fresh));
        expect(note?.data.title === "final", "commands in one push must run in order");
      },
    ],
    [
      "since",
      async () => {
        const epoch = await epochOf(scopeA);
        const [first, second] = [create("first"), create("second")];
        // One push each: batch order is the ordering check's.
        const [r1] = await commit(scopeA, first);
        const [r2] = await commit(scopeA, second);
        const after = await a.pull(scopeA, { since: r1!.seq, epoch });
        expect(!ids(after.rows).includes(noteId(first)), "a pull must skip entries up to since");
        expect(ids(after.rows).includes(noteId(second)), "a pull must carry entries after since");
        expect(after.seq === r2!.seq, `seq must be the last entry: ${after.seq} != ${r2!.seq}`);
        const none = await a.pull(scopeA, { since: r2!.seq, epoch });
        expect(none.rows.length === 0 && none.deleted.length === 0, "nothing past the last seq");
        expect(none.seq === r2!.seq && !none.has_more, "an empty pull keeps since as seq");
        const one = await a.pull(scopeA, { since: r1!.seq - 1, epoch, limit: 1 });
        expect(one.seq === r1!.seq && one.has_more, "limit must page the change log");
        expect(same(ids(one.rows), [noteId(first)]), "a page of one entry names one row");
        // A row changed several times appears once, at its current version.
        const busy = create("v1");
        const [r3] = await commit(scopeA, busy);
        await commit(scopeA, rename(noteId(busy), "v2"));
        await commit(scopeA, rename(noteId(busy), "v3"));
        const page = await a.pull(scopeA, { since: r3!.seq - 1, epoch });
        const rows = page.rows.filter((r) => r.id === noteId(busy));
        expect(rows.length === 1, "a row changed several times must appear once");
        expect(rows[0]!.version === 3 && rows[0]!.data.title === "v3", "at its current version");
      },
    ],
    [
      "tombstones",
      async () => {
        const epoch = await epochOf(scopeA);
        const note = create("doomed");
        const [made] = await commit(scopeA, note);
        await commit(scopeA, del(noteId(note)));
        for (const since of [made!.seq - 1, made!.seq]) {
          const page = await a.pull(scopeA, { since, epoch });
          expect(!ids(page.rows).includes(noteId(note)), "a deleted row must not be in rows");
          const gone = page.deleted.find((t) => t.id === noteId(note));
          expect(gone?.kind === "note" && gone.version === 2, "a delete must be a tombstone");
        }
      },
    ],
    [
      "replayed command ids",
      async () => {
        const epoch = await epochOf(scopeA);
        const c = create("once");
        const [first] = await a.push(scopeA, [c]);
        const { seq } = accepted(first);
        const [again] = await a.push(scopeA, [c]);
        expect(same(again, first), "a replay must get its first receipt back, unchanged");
        const [changed] = await a.push(scopeA, [{ ...c, args: { ...c.args, title: "twice" } }]);
        expect(same(changed, first), "a replay with other args still gets the first receipt");
        const quiet = await a.pull(scopeA, { since: seq, epoch });
        expect(quiet.rows.length === 0, "a replay must not run again");
        // Two replays at once: one applies, both see its receipt.
        const race = create("raced");
        const [x, y] = await Promise.all([a.push(scopeA, [race]), a.push(scopeA, [race])]);
        expect(same(x, y), "concurrent replays must get the same receipt");
        const raced = await a.pull(scopeA, { since: quiet.seq, epoch });
        expect(raced.rows.length === 1 && raced.seq > quiet.seq, "concurrent replays apply once");
        const [taken] = await b.push(scopeB, [c]);
        expect(
          taken?.status === "rejected" && taken.code === "command_id_in_use",
          `a command id used in another scope must be rejected: ${JSON.stringify(taken)}`,
        );
      },
    ],
    [
      "version conflicts",
      async () => {
        const epoch = await epochOf(scopeA);
        const note = create("base");
        const id = noteId(note);
        await commit(scopeA, note);
        const ref = (version: number) => [{ kind: "note", id, version }];
        const [ok] = await commit(scopeA, rename(id, "mine", ref(1)));
        const [lost] = await a.push(scopeA, [rename(id, "theirs", ref(1))]);
        expect(
          lost?.status === "conflicted",
          `a stale base version must conflict: ${lost?.status}`,
        );
        expect(lost.code === "version_conflict", `expected version_conflict, got ${lost.code}`);
        const current = (lost.result as { current?: RowRef[] } | undefined)?.current;
        if (current) expect(same(current, ref(2)), `result.current must list the current version`);
        const page = await a.pull(scopeA, { since: ok!.seq, epoch });
        expect(page.rows.length === 0, "a conflicted command must write nothing");
        // No base versions: last write wins.
        const [lww] = await commit(scopeA, rename(id, "last"));
        const row = (await a.pull(scopeA, { since: lww!.seq - 1, epoch })).rows[0];
        expect(
          row?.version === 3 && row.data.title === "last",
          "without base versions, last write wins",
        );
      },
    ],
    [
      "epoch reset",
      async () => {
        const epoch = await epochOf(scopeA);
        // Two entries, so a reset that reads from since - 1 shows.
        const [, r] = await commit(scopeA, create("before"), create("anchor"));
        const since = r!.seq;
        expect(!(await a.pull(scopeA, { since, epoch })).reset, "the current epoch must not reset");
        const boot = await a.pull(scopeA, { epoch: "conformance-stale", limit: 1 });
        expect(!boot.reset, "a bootstrap (since 0) never resets");
        const first = { seq: boot.seq, rows: boot.rows, deleted: boot.deleted };
        for (const [what, q] of [
          ["a stale epoch", { since, epoch: "conformance-stale" }],
          ["a missing epoch", { since }],
          ["since past the last seq", { since: since + 1_000_000, epoch }],
        ] as const) {
          const page = await a.pull(scopeA, { ...q, limit: 1 });
          expect(page.reset, `${what} must reset`);
          expect(page.epoch === epoch, `a reset must hand out the current epoch`);
          expect(
            same({ seq: page.seq, rows: page.rows, deleted: page.deleted }, first),
            "a reset must read from 0, as a bootstrap does",
          );
        }
      },
    ],
    [
      "scope isolation",
      async () => {
        await expectError(await client(null).pullRaw(scopeA), 401, "unauthenticated");
        await expectError(await b.pullRaw(scopeA), 403, "scope_forbidden");
        await expectError(await a.pullRaw(scopeB), 403, "scope_forbidden");
        await expectError(await b.pushRaw(scopeA, [create("intruder")]), 403, "scope_forbidden");
        await expectError(
          await b.call(`/stream?${new URLSearchParams({ scope: scopeA })}`),
          403,
          "scope_forbidden",
        );
        const epoch = await epochOf(scopeA);
        const mine = create("only in A");
        const [r] = await commit(scopeA, mine);
        await commit(scopeB, create("only in B"));
        const quiet = await a.pull(scopeA, { since: r!.seq, epoch });
        expect(quiet.rows.length === 0, "a write to scope B must not reach scope A");
        let page = await b.pull(scopeB);
        for (let pages = 1; ; pages++) {
          expect(pages <= MAX_PAGES, `scope B still has_more after ${MAX_PAGES} pages`);
          expect(!ids(page.rows).includes(noteId(mine)), "scope B must not see scope A's rows");
          if (!page.has_more) break;
          const last = page.seq;
          page = await b.pull(scopeB, { since: last, epoch: page.epoch, limit: MAX_PULL_LIMIT });
          expect(page.seq > last, "has_more must mean the next page moves seq");
        }
      },
    ],
    [
      "write permission",
      async () => {
        const epoch = await epochOf(scopeA);
        const [anchor] = await commit(scopeA, create("anchor"));
        const batch = [create("read-only"), create("read-only too")];
        for (const denied of await reader.push(scopeA, batch))
          expect(
            denied.status === "rejected" && denied.code === "permission_denied",
            `every command a read-only caller pushes must be permission_denied: ${JSON.stringify(denied)}`,
          );
        const quiet = await a.pull(scopeA, { since: anchor!.seq, epoch });
        expect(quiet.rows.length === 0, "a denied command must write nothing");
        // Nothing ran, so nothing was stored: the same commands run for a writer.
        const firsts = await commit(scopeA, ...batch);
        const replayed = await reader.push(scopeA, batch);
        expect(
          same(replayed, firsts),
          `a read-only caller's replay still gets its first receipt: ${JSON.stringify(replayed)}`,
        );
      },
    ],
    [
      "filtered pull",
      async () => {
        const epoch = await epochOf(scopeA);
        const [anchor] = await commit(scopeA, create("anchor"));
        const [mine, open] = [create("ann's only", true), create("everyone's")];
        await commit(scopeA, mine, open);
        for (const [who, c] of [
          ["the other writer", a2],
          ["the reader", reader],
        ] as const) {
          const page = await drain(c, scopeA, anchor!.seq, epoch);
          expect(page.rows.includes(noteId(open)), `${who} must get the rows they may see`);
          expect(
            !page.rows.includes(noteId(mine)) && !page.deleted.includes(noteId(mine)),
            `${who} must get nothing about a row they may not see, not even a tombstone`,
          );
        }
        const own = await drain(a, scopeA, anchor!.seq, epoch);
        expect(own.rows.includes(noteId(mine)), "a private row must reach the user who may see it");
      },
    ],
    [
      "revoked row",
      async () => {
        const epoch = await epochOf(scopeA);
        const note = create("shared, then hidden");
        const [made] = await commit(scopeA, note);
        const before = await drain(a2, scopeA, made!.seq - 1, epoch);
        expect(before.rows.includes(noteId(note)), "the other writer must see a shared row");
        await commit(scopeA, hide(noteId(note)));
        for (const [who, c] of [
          ["the other writer", a2],
          ["the reader", reader],
        ] as const) {
          const after = await drain(c, scopeA, before.seq, epoch);
          expect(
            after.deleted.includes(noteId(note)) && !after.rows.includes(noteId(note)),
            `a row ${who} may no longer see must reach them as a tombstone`,
          );
        }
        const fresh = await drain(a2, scopeA, 0, epoch);
        expect(
          !fresh.rows.includes(noteId(note)) && !fresh.deleted.includes(noteId(note)),
          "a bootstrap after a revoke carries nothing about the row, not even a tombstone",
        );
        const kept = await drain(a, scopeA, before.seq, epoch);
        expect(
          kept.rows.includes(noteId(note)) && !kept.deleted.includes(noteId(note)),
          "the user who still sees the row must keep it",
        );
      },
    ],
    [
      "granted row",
      async () => {
        const epoch = await epochOf(scopeA);
        const note = create("hidden, then shared", true);
        const [made] = await commit(scopeA, note);
        const before = await drain(a2, scopeA, made!.seq - 1, epoch);
        expect(!before.rows.includes(noteId(note)), "the other writer must not see a private row");
        await commit(scopeA, show(noteId(note)));
        for (const [who, c] of [
          ["the other writer", a2],
          ["the reader", reader],
        ] as const) {
          const after = await drain(c, scopeA, before.seq, epoch);
          expect(after.rows.includes(noteId(note)), `a row granted later must reach ${who}`);
        }
      },
    ],
    [
      "unseen row write",
      async () => {
        const epoch = await epochOf(scopeA);
        const note = create("ann's only", true);
        const id = noteId(note);
        const [made] = await commit(scopeA, note);
        const attempts = [
          rename(id, "taken over"),
          rename(id, "taken over", [{ kind: "note", id, version: 1 }]),
          rename(id, "taken over", [{ kind: "note", id, version: 7 }]),
          { ...create("overwrite"), args: { id, title: "overwrite" } },
          show(id),
          del(id),
        ];
        for (const r of await a2.push(scopeA, attempts))
          expect(
            r.status === "rejected" && r.code === "permission_denied" && !("result" in r),
            `a command on a row the caller can't see must be permission_denied, revealing nothing: ${JSON.stringify(r)}`,
          );
        const quiet = await a.pull(scopeA, { since: made!.seq, epoch });
        expect(
          quiet.rows.length === 0 && quiet.deleted.length === 0,
          "a denied write writes nothing",
        );
      },
    ],
    [
      "windowed bootstrap",
      async () => {
        const epoch = await epochOf(scopeA);
        const [open, done] = [create("open"), createDone("done")];
        await commit(scopeA, open, done);
        const boot = await drain(a, scopeA, 0, epoch, OPEN);
        expect(
          boot.rows.includes(noteId(open)),
          "a windowed bootstrap must carry rows in the window",
        );
        expect(
          !boot.rows.includes(noteId(done)) && !boot.deleted.includes(noteId(done)),
          "a windowed bootstrap must carry nothing about rows outside the window",
        );
        await expectError(
          await a.pullRaw(scopeA, { windows: "note.conformance_none" }),
          400,
          "invalid_request",
        );
      },
    ],
    [
      "entering a window",
      async () => {
        const epoch = await epochOf(scopeA);
        const note = createDone("closed, then reopened");
        const [made] = await commit(scopeA, note);
        const before = await drain(a, scopeA, made!.seq - 1, epoch, OPEN);
        expect(!before.rows.includes(noteId(note)), "a row outside the window must not arrive");
        await commit(scopeA, setDone(noteId(note), false));
        const after = await drain(a, scopeA, before.seq, epoch, OPEN);
        expect(after.rows.includes(noteId(note)), "a row entering the window must arrive");
      },
    ],
    [
      "leaving a window",
      async () => {
        const epoch = await epochOf(scopeA);
        // A client may hold a row logged after its `since`: one that two cursors joined at the
        // lower place brought (docs/protocol.md, "Partial pull"). It must leave too.
        const [anchor] = await commit(scopeA, create("anchor"));
        const joined = create("open, joined, then closed");
        const [made0] = await commit(scopeA, joined);
        const held = await drain(a, scopeA, made0!.seq - 1, epoch, OPEN);
        expect(held.rows.includes(noteId(joined)), "a row in the window must arrive");
        await commit(scopeA, setDone(noteId(joined), true));
        const low = await drain(a, scopeA, anchor!.seq, epoch, OPEN);
        expect(
          low.deleted.includes(noteId(joined)) && !low.rows.includes(noteId(joined)),
          "a row leaving the window must reach a pull whose since is before it was logged, as a tombstone",
        );
        const note = create("open, then closed");
        const [made] = await commit(scopeA, note);
        const before = await drain(a, scopeA, made!.seq - 1, epoch, OPEN);
        expect(before.rows.includes(noteId(note)), "a row in the window must arrive");
        await commit(scopeA, setDone(noteId(note), true));
        // drain refuses a reset: leaving is no reset.
        const after = await drain(a, scopeA, before.seq, epoch, OPEN);
        expect(
          after.deleted.includes(noteId(note)) && !after.rows.includes(noteId(note)),
          "a row leaving the window must reach the client as a tombstone",
        );
        const whole = await drain(a, scopeA, before.seq, epoch);
        expect(whole.rows.includes(noteId(note)), "a whole pull still carries the row");
      },
    ],
    [
      "on-demand fetch",
      async () => {
        const epoch = await epochOf(scopeA);
        const title = `fetched ${uuid()}`;
        const [one, two, other, mine] = [
          create(title),
          create(title),
          create("not fetched"),
          create("ann's only", true),
        ];
        await commit(scopeA, one, two, other, mine);
        const got = await a2.fetch(scopeA, [
          { kind: "note", id: noteId(one) },
          { kind: "note", id: noteId(mine) },
          { kind: "note", field: "title", value: title },
        ]);
        expect(got.epoch === epoch, "a fetch carries the scope's epoch");
        expect(
          same(ids(got.rows).sort(), [noteId(one), noteId(two)].sort()),
          `a fetch must return each row its keys name once, and none the caller may not see: ${ids(got.rows)}`,
        );
        await commit(scopeA, rename(noteId(one), "renamed"));
        const page = await a2.pull(scopeA, { since: got.seq, epoch, kinds: "note" });
        const row = page.rows.find((r) => r.id === noteId(one));
        expect(row?.data.title === "renamed", "a pull naming the kind keeps fetched rows current");
        const tooMany = Array.from({ length: MAX_FETCH_KEYS + 1 }, () => ({
          kind: "note",
          id: uuid(),
        }));
        await expectError(
          await a.call("/fetch", {
            method: "POST",
            body: JSON.stringify({ scope: scopeA, keys: tooMany }),
          }),
          400,
          "invalid_request",
        );
        await expectError(
          await b.call("/fetch", {
            method: "POST",
            body: JSON.stringify({ scope: scopeA, keys: [{ kind: "note", id: noteId(one) }] }),
          }),
          403,
          "scope_forbidden",
        );
      },
    ],
    [
      "unasked kind",
      async () => {
        const epoch = await epochOf(scopeA);
        const [anchor] = await commit(scopeA, create("anchor"));
        const doomed = create("doomed");
        await commit(scopeA, create("not asked for"), doomed);
        const [last] = await commit(scopeA, del(noteId(doomed)));
        const page = await drain(a, scopeA, anchor!.seq - 1, epoch, {
          kinds: "conformance_other",
        });
        expect(
          page.rows.length === 0 && page.deleted.length === 0,
          "a pull must carry nothing of a kind it did not ask for, not even a tombstone",
        );
        expect(page.seq >= last!.seq, "a pull of nothing still moves seq");
      },
    ],
    [
      "compacted bootstrap",
      async () => {
        const [anchor] = await commit(scopeA, create("anchor"));
        const note = create("v0");
        await commit(scopeA, note);
        for (let i = 1; i <= 5; i++) await commit(scopeA, rename(noteId(note), `v${i}`));
        // Big pages up to the anchor (never past it on a log with an entry per change), then
        // small ones, so a log that kept every rename would name the note on several pages.
        const named: PullResponse["rows"] = [];
        let since = 0;
        let epoch: string | undefined;
        for (let pages = 1; ; pages++) {
          expect(pages <= MAX_PAGES, `still has_more after ${MAX_PAGES} pages`);
          const limit = since < anchor!.seq ? Math.min(MAX_PULL_LIMIT, anchor!.seq - since) : 2;
          const page = await a.pull(scopeA, { since, limit, ...(epoch && { epoch }) });
          expect(!page.reset, "a bootstrap's pages must not reset");
          named.push(...page.rows.filter((r) => r.id === noteId(note)));
          ({ seq: since, epoch } = page);
          if (!page.has_more) break;
        }
        expect(
          named.length === 1,
          `a row changed many times must be on one page of a bootstrap, not ${named.length}`,
        );
        expect(named[0]!.version === 6, "at its current version");
        // From just before the note, one entry a page: every page past it holds another change.
        let [pages, onPages] = [0, 0];
        for (let page = { seq: anchor!.seq, has_more: true }; page.has_more;) {
          expect(++pages <= MAX_PAGES, `still has_more after ${MAX_PAGES} pages`);
          const next: PullResponse = await a.pull(scopeA, {
            since: page.seq,
            epoch: epoch!,
            limit: 1,
          });
          if (next.rows.some((r) => r.id === noteId(note))) onPages++;
          page = next;
        }
        expect(onPages === 1, "a row changed many times must be on one page of a catch-up");
      },
    ],
    [
      "delete while behind",
      async () => {
        const epoch = await epochOf(scopeA);
        const [held, doomed] = [create("held"), create("doomed")];
        const [, r] = await commit(scopeA, held, doomed);
        await commit(scopeA, del(noteId(doomed)));
        await commit(scopeA, rename(noteId(held), "renamed"), create("after"));
        const page = await drain(a, scopeA, r!.seq, epoch);
        expect(
          page.deleted.includes(noteId(doomed)),
          "a client behind by several changes must still get every delete among them",
        );
        expect(page.rows.includes(noteId(held)), "and every change");
      },
    ],
    [
      "re-created row",
      async () => {
        // Born again at the re-create, though the readers' visibility entries from before the
        // delete outlive it: a reader past the delete never held the row.
        const epoch = await epochOf(scopeA);
        const reborn = create("hidden, deleted, made again");
        await commit(scopeA, reborn);
        await commit(scopeA, hide(noteId(reborn)));
        const [deleted] = await commit(scopeA, del(noteId(reborn)));
        await commit(scopeA, { ...create("again"), args: { id: noteId(reborn), title: "again" } });
        await commit(scopeA, hide(noteId(reborn)));
        const after = await drain(reader, scopeA, deleted!.seq, epoch);
        expect(
          !after.rows.includes(noteId(reborn)) && !after.deleted.includes(noteId(reborn)),
          "a row re-created after a reader's since must reach them as nothing when hidden again",
        );
      },
    ],
    [
      "tombstone horizon",
      async () => {
        const epoch = await epochOf(scopeA);
        const [anchor] = await commit(scopeA, create("anchor"));
        const doomed = create("doomed");
        await commit(scopeA, doomed);
        const [gone] = await commit(scopeA, del(noteId(doomed)));
        await commit(scopeA, { id: uuid(), name: "notes.prune_tombstones", args: {} });
        const old = await a.pull(scopeA, { since: anchor!.seq, epoch, limit: 1 });
        expect(old.reset, "a client older than the last pruned tombstone must reset");
        const seen = await a.pull(scopeA, { since: gone!.seq, epoch, limit: 1 });
        expect(!seen.reset, "a client that saw the last pruned tombstone must not reset");
      },
    ],
    [
      "batch too large",
      async () => {
        const many = Array.from({ length: MAX_PUSH_COMMANDS + 1 }, () => create("many"));
        await expectError(await a.pushRaw(scopeA, many), 413, "batch_too_large");
        const big = create("x".repeat(MAX_PUSH_BYTES));
        await expectError(await a.pushRaw(scopeA, [big]), 413, "batch_too_large");
      },
    ],
    [
      "invalid input",
      async () => {
        await expectError(await a.pullRaw(scopeA, { since: "x" }), 400, "invalid_request");
        const nameless = { scope: scopeA, commands: [{ id: uuid(), args: {} }] };
        const res = await a.call("/push", { method: "POST", body: JSON.stringify(nameless) });
        await expectError(res, 400, "invalid_request");
        await expectError(await a.call("/stream"), 400, "invalid_request");
      },
    ],
    [
      "protocol version",
      async () => {
        const pullA = `/pull?${new URLSearchParams({ scope: scopeA })}`;
        // Every other check sends the matching version. Missing is read as version 1 for now.
        const unversioned = create("unversioned");
        const missing = {
          pull: await a.call(pullA, {}, null),
          push: await a.call(
            "/push",
            { method: "POST", body: JSON.stringify({ scope: scopeA, commands: [unversioned] }) },
            null,
          ),
          stream: await a.call(`/stream?${new URLSearchParams({ scope: scopeA })}`, {}, null),
        };
        for (const [route, res] of Object.entries(missing)) {
          await res.body?.cancel();
          expect(
            res.status === 200,
            `a ${route} without ${PROTOCOL_HEADER} must be read as version 1: got ${res.status}`,
          );
        }
        const other = `${PROTOCOL_VERSION + 1}`;
        const made = create("unspoken");
        const refused = {
          pull: await a.call(pullA, {}, other),
          push: await a.call(
            "/push",
            { method: "POST", body: JSON.stringify({ scope: scopeA, commands: [made] }) },
            other,
          ),
          stream: await a.call(`/stream?${new URLSearchParams({ scope: scopeA })}`, {}, other),
        };
        for (const [route, res] of Object.entries(refused)) {
          const error = await expectError(res, 426, "protocol_mismatch");
          expect(
            error.supported?.includes(PROTOCOL_VERSION),
            `${route}'s protocol_mismatch must list the versions the server speaks: ${JSON.stringify(error)}`,
          );
        }
        const [after] = await a.push(scopeA, [rename(noteId(made), "spoken")]);
        expect(
          after?.status === "rejected" && after.code === "not_found",
          `a push refused for its version must run nothing: ${JSON.stringify(after)}`,
        );
      },
    ],
    [
      "unknown command",
      async () => {
        const [before, after] = [create("before"), create("after")];
        const unknown = { id: uuid(), name: "conformance.no_such_command", args: {} };
        const [r1, r2, r3] = await a.push(scopeA, [before, unknown, after]);
        expect(
          r2?.status === "rejected" && r2.code === "unknown_command",
          `a command the app doesn't have must be rejected unknown_command: ${JSON.stringify(r2)}`,
        );
        accepted(r1);
        accepted(r3);
      },
    ],
    [
      "limit cap",
      async () => {
        const epoch = await epochOf(scopeA);
        const [anchor] = await commit(scopeA, create("anchor"));
        for (let left = MAX_PULL_LIMIT + 1; left > 0; left -= MAX_PUSH_COMMANDS)
          await commit(
            scopeA,
            ...Array.from({ length: Math.min(left, MAX_PUSH_COMMANDS) }, () => create("cap")),
          );
        const page = await a.pull(scopeA, { since: anchor!.seq, epoch, limit: MAX_PULL_LIMIT * 2 });
        const got = page.rows.length + page.deleted.length;
        expect(
          got <= MAX_PULL_LIMIT && page.has_more,
          `a pull asking for more than ${MAX_PULL_LIMIT} must get at most ${MAX_PULL_LIMIT}: ${got}`,
        );
      },
    ],
    [
      "stream poke",
      async () => {
        const query = new URLSearchParams([
          ["scope", scopeA],
          ["scope", scopeB],
        ]);
        const res = await reader.call(`/stream?${query}`);
        expect(res.status === 200 && res.body, `stream answered ${res.status}`);
        const events = sse(res.body, streamTimeoutMs);
        try {
          const opened = [await events.next(), await events.next()];
          const scopes = opened.map((e) => e.scope).sort();
          expect(
            same(scopes, [scopeA, scopeB].sort()),
            `the stream must open with one event per scope: ${scopes}`,
          );
          const open = opened.find((e) => e.scope === scopeA)!;
          const [r] = await commit(scopeA, create("poke"));
          let event = open;
          while (event.scope !== scopeA || event.seq < r!.seq) event = await events.next();
          expect(event.epoch === open.epoch, "a poke carries the scope's epoch");
        } finally {
          await events.close();
        }
      },
    ],
  ];

  // docs/protocol.md, "Commands over several requests": what an adapter whose command writes in
  // several requests still guarantees. One that writes a command in one transaction passes too.
  const pair = (ids: string[], title: string, base_versions?: RowRef[], stop = false): Command => ({
    id: uuid(),
    name: "notes.rename_pair",
    args: { ids, title, ...(stop && { stop: true }) },
    ...(base_versions && { base_versions }),
  });
  /** Two new notes at version 1, and the seq after them. */
  const twoNotes = async () => {
    const notes = [create("one"), create("two")];
    const [, r] = await commit(scopeA, ...notes);
    return { ids: notes.map(noteId), seq: r!.seq };
  };
  const v1 = (ids: string[]) => ids.map((id) => ({ kind: "note", id, version: 1 }));
  if (severalRequests)
    checks.push(
      [
        "several requests: own writes",
        async () => {
          const epoch = await epochOf(scopeA);
          const { ids, seq } = await twoNotes();
          // Its second write meets the first note moved, by this command only: no conflict.
          await commit(scopeA, pair(ids, "both", v1(ids)));
          const page = await a.pull(scopeA, { since: seq, epoch });
          expect(
            same(
              page.rows.map((r) => [r.id, r.version, r.data.title]).sort(),
              ids.map((id) => [id, 2, "both"]).sort(),
            ),
            "a command's own earlier write must not conflict with its later one",
          );
        },
      ],
      [
        "several requests: moved base",
        async () => {
          const epoch = await epochOf(scopeA);
          const { ids } = await twoNotes();
          const [moved] = await commit(scopeA, rename(ids[1]!, "theirs"));
          const [lost] = await a.push(scopeA, [pair(ids, "mine", v1(ids))]);
          expect(lost?.status === "conflicted", `a moved base row must conflict: ${lost?.status}`);
          const page = await a.pull(scopeA, { since: moved!.seq, epoch });
          expect(page.rows.length === 0, "a command conflicted on its first write writes nothing");
        },
      ],
      [
        "several requests: stopped after a write",
        async () => {
          const epoch = await epochOf(scopeA);
          const { ids: notes, seq } = await twoNotes();
          const c = pair(notes, "half", undefined, true);
          const [first] = await a.push(scopeA, [c]);
          expect(
            first?.status === "rejected" && first.code === "stopped",
            `expected rejected stopped, got ${JSON.stringify(first)}`,
          );
          // Its first write may stay (several requests) or not (one transaction); never its second.
          const after = await a.pull(scopeA, { since: seq, epoch });
          expect(
            !ids(after.rows).includes(notes[1]!),
            "a stopped command's later write must not happen",
          );
          const [again] = await a.push(scopeA, [c]);
          expect(same(again, first), "a resend must get its first receipt back, unchanged");
          const quiet = await a.pull(scopeA, { since: after.seq, epoch });
          expect(quiet.rows.length === 0, "a resend must not run it again");
        },
      ],
    );

  const unknown = skip.filter((name) => !checks.some(([n]) => n === name));
  if (unknown.length) throw new Error(`no such checks to skip: ${unknown.join(", ")}`);
  const results: CheckResult[] = [];
  for (const [name, check] of checks) {
    if (skip.includes(name)) continue;
    try {
      await check();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return results;
}

/** Reads `seq` events from a server-sent events body, each within `timeoutMs`. */
function sse(body: ReadableStream<Uint8Array>, timeoutMs: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(): Promise<StreamEvent> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const lines = frame.split("\n");
          if (!lines.includes("event: seq")) continue; // a ping or another event
          const data = lines
            .find((l) => l.startsWith("data:"))!
            .slice(5)
            .trim();
          return valid<StreamEvent>("StreamEvent", JSON.parse(data));
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no stream event within ${timeoutMs} ms`)),
            Math.max(0, deadline - Date.now()),
          );
        });
        const chunk = await Promise.race([reader.read(), timeout]).finally(() =>
          clearTimeout(timer),
        );
        expect(!chunk.done, "the stream ended");
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
      }
    },
    close: () => reader.cancel().catch(() => {}),
  };
}
