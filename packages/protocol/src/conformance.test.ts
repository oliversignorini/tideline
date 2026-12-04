// The conformance suite passes against the reference server and fails when one rule is broken.
import { describe, expect, it } from "vitest";

import { runConformance, type CheckResult } from "./conformance.ts";
import { createDemoServer } from "./demo.ts";
import { MAX_PULL_LIMIT, MAX_PUSH_BYTES, MAX_PUSH_COMMANDS } from "./index.ts";
import type { PullResponse } from "./index.ts";
import type {
  LogEntry,
  ReferenceServer,
  ReferenceServerOptions,
  ScopeSnapshot,
} from "./server.ts";

const BASE = "http://demo";

/** The demo server's handler as `fetch`, with an optional tamper to break one rule. */
function fetcher(
  server: ReferenceServer,
  tamper: (req: Request, res: Response) => Promise<Response> = async (_, res) => res,
): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    return tamper(req.clone(), await server.handle(req));
  };
}

const failed = (results: CheckResult[]) => results.filter((r) => !r.ok).map((r) => r.name);

/** Rewrites a pull response's JSON body. */
const editPull =
  (edit: (body: Record<string, unknown>) => void) => async (req: Request, res: Response) => {
    if (!new URL(req.url).pathname.endsWith("/pull") || res.status !== 200) return res;
    const body = await res.json();
    edit(body);
    return Response.json(body);
  };

/** Pulls of scope a by anyone but ann, rewritten by `edit`, which may ask the server as ann. */
const editOthersPull =
  (
    s: ReferenceServer,
    edit: (body: PullResponse, asAnn: () => Promise<PullResponse>) => Promise<void> | void,
  ) =>
  async (req: Request, res: Response) => {
    const url = new URL(req.url);
    const auth = req.headers.get("authorization");
    if (!url.pathname.endsWith("/pull") || url.searchParams.get("scope") !== "a") return res;
    if (res.status !== 200 || auth === "Bearer ann") return res;
    const body = (await res.json()) as PullResponse;
    const asAnn = async () =>
      (await s.handle(new Request(url, { headers: { authorization: "Bearer ann" } }))).json();
    await edit(body, asAnn);
    return Response.json(body);
  };

/** The demo's private notes, but a row once hidden from a user stays hidden from them. */
function stickyHides(): ReferenceServerOptions["canSee"] {
  const hidden = new Set<string>();
  return (user, _scope, row) => {
    if (hidden.has(`${user}:${row.id}`)) return false;
    const sees = typeof row.data.private_to !== "string" || row.data.private_to === user;
    if (!sees) hidden.add(`${user}:${row.id}`);
    return sees;
  };
}

/** Pulls that name `param`, rewritten by `edit`. */
const editPartialPull =
  (param: string, edit: (body: PullResponse, url: URL) => Promise<void> | void) =>
  async (req: Request, res: Response) => {
    const url = new URL(req.url);
    if (!url.pathname.endsWith("/pull") || !url.searchParams.has(param) || res.status !== 200)
      return res;
    const body = (await res.json()) as PullResponse;
    await edit(body, url);
    return Response.json(body);
  };

/** The demo's open-notes window, but a note once seen done stays out of it. */
function stickyDone(): NonNullable<ReferenceServerOptions["windows"]> {
  const closed = new Set<string>();
  return {
    note: {
      open: (_user, row) => {
        if (row.data.done === true) closed.add(row.id);
        return !closed.has(row.id);
      },
    },
  };
}

/** After every push, its scope's state rewritten by `edit` and put back under the same epoch. */
const afterPush =
  (edit: (snap: ScopeSnapshot, scope: string) => void) =>
  (s: ReferenceServer): typeof fetch =>
  async (input, init) => {
    const req = new Request(input, init);
    const res = await s.handle(req.clone());
    if (!req.url.endsWith("/push") || res.status !== 200) return res;
    const { scope } = await req.json();
    const snap = s.snapshot(scope);
    edit(snap, scope);
    s.restore(scope, snap, { keepEpoch: true });
    return res;
  };

/** A log that keeps every entry it ever wrote, as one without compaction does. */
function everyEntry() {
  const kept = new Map<string, Map<number, LogEntry>>();
  return afterPush((snap, scope) => {
    const log = kept.get(scope) ?? new Map<number, LogEntry>();
    kept.set(scope, log);
    for (const e of snap.log) log.set(e.seq, e);
    snap.log = [...log.values()].sort((x, y) => x.seq - y.seq);
  });
}

/** Answers a 400 on `path` with a 500, as an adapter that crashes on bad input would. */
const crashOn400 = (path: string) => async (req: Request, res: Response) =>
  new URL(req.url).pathname.endsWith(path) && res.status === 400
    ? Response.json({ error: { code: "internal_error", message: "boom" } }, { status: 500 })
    : res;

describe("conformance", () => {
  it("passes against the reference server", async () => {
    const results = await runConformance(BASE, { fetch: fetcher(createDemoServer()) });
    expect(failed(results)).toEqual([]);
    expect(results.map((r) => r.name)).toEqual([
      "ordering",
      "since",
      "tombstones",
      "replayed command ids",
      "version conflicts",
      "epoch reset",
      "scope isolation",
      "write permission",
      "filtered pull",
      "revoked row",
      "granted row",
      "unseen row write",
      "windowed bootstrap",
      "entering a window",
      "leaving a window",
      "on-demand fetch",
      "unasked kind",
      "batch too large",
      "invalid input",
      "protocol version",
      "unknown command",
      "limit cap",
      "compacted bootstrap",
      "delete while behind",
      "tombstone horizon",
      "stream poke",
    ]);
  });

  it("skips the named checks and refuses an unknown name", async () => {
    const fetch = fetcher(createDemoServer());
    const results = await runConformance(BASE, { fetch, skip: ["revoked row", "granted row"] });
    expect(failed(results)).toEqual([]);
    expect(results.map((r) => r.name)).not.toContain("revoked row");
    expect(results.map((r) => r.name)).not.toContain("granted row");
    expect(results).toHaveLength(24);
    await expect(runConformance(BASE, { fetch, skip: ["revoked rows"] })).rejects.toThrow(
      "no such checks to skip: revoked rows",
    );
  });

  it("runs the several-request checks when asked", async () => {
    const fetch = fetcher(createDemoServer());
    const results = await runConformance(BASE, { fetch, severalRequests: true });
    expect(failed(results)).toEqual([]);
    expect(results.map((r) => r.name).slice(-3)).toEqual([
      "several requests: own writes",
      "several requests: moved base",
      "several requests: stopped after a write",
    ]);
  });

  it("fails an adapter that runs a stopped command again on a resend", async () => {
    // Forgets every rejected receipt, so a resend runs the command again.
    const server = createDemoServer();
    const forget = async (req: Request, res: Response) => {
      if (!new URL(req.url).pathname.endsWith("/push") || res.status !== 200) return res;
      const body = (await res.json()) as { results: { code?: string }[] };
      for (const r of body.results)
        if (r.code === "stopped") r.code = `stopped-${crypto.randomUUID()}`;
      return Response.json(body);
    };
    const results = await runConformance(BASE, {
      fetch: fetcher(server, forget),
      severalRequests: true,
    });
    expect(failed(results)).toEqual(["several requests: stopped after a write"]);
  });

  it("passes over a real port", async () => {
    const http = await createDemoServer().listen(0);
    try {
      expect(failed(await runConformance(http.url))).toEqual([]);
    } finally {
      await http.close();
    }
  });

  // The check a tamper must fail, or the checks when it breaks a hook more than one route uses.
  const broken: [string, string | string[], (server: ReferenceServer) => typeof fetch][] = [
    [
      "a push that runs a batch backwards",
      "ordering",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/push")) return s.handle(req);
        const body = await req.json();
        body.commands.reverse();
        const res = await s.handle(new Request(req.url, { ...init, body: JSON.stringify(body) }));
        if (res.status !== 200) return res;
        const out = await res.json();
        out.results.reverse();
        return Response.json(out);
      },
    ],
    [
      "a pull that drops tombstones",
      ["tombstones", "delete while behind"],
      // The writer's whole pulls only: other readers' tombstones belong to the revoked row check,
      // a windowed pull's to leaving a window.
      (s) =>
        fetcher(s, async (req, res) =>
          req.headers.get("authorization") === "Bearer ann" &&
          !new URL(req.url).searchParams.has("windows")
            ? editPull((b) => (b.deleted = []))(req, res)
            : res,
        ),
    ],
    [
      "a pull that never resets",
      ["epoch reset", "tombstone horizon"],
      (s) =>
        fetcher(
          s,
          editPull((b) => (b.reset = false)),
        ),
    ],
    [
      "a reset that drops every row",
      "epoch reset",
      (s) =>
        fetcher(
          s,
          editPull((b) => {
            if (b.reset) Object.assign(b, { seq: 0, rows: [], deleted: [], has_more: false });
          }),
        ),
    ],
    [
      "a reset that reads from since - 1",
      "epoch reset",
      (s) =>
        fetcher(s, async (req, res) => {
          const url = new URL(req.url);
          if (!url.pathname.endsWith("/pull") || res.status !== 200) return res;
          const body = await res.json();
          if (!body.reset) return Response.json(body);
          url.searchParams.set("since", String(Number(url.searchParams.get("since")) - 1));
          url.searchParams.set("epoch", body.epoch);
          const mid = await (await s.handle(new Request(url, req))).json();
          return Response.json({ ...mid, reset: true });
        }),
    ],
    [
      "a pull of scope B that always has more",
      "scope isolation",
      (s) =>
        fetcher(s, async (req, res) => {
          const url = new URL(req.url);
          if (!url.pathname.endsWith("/pull") || url.searchParams.get("scope") !== "b") return res;
          if (res.status !== 200) return res;
          const body = await res.json();
          const since = Number(url.searchParams.get("since") ?? 0);
          return Response.json({ ...body, has_more: true, seq: Math.max(body.seq, since) + 1 });
        }),
    ],
    [
      "a write hook that denies only the first command of a batch",
      "write permission",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/push") || req.headers.get("authorization") !== "Bearer cat")
          return s.handle(req);
        const body = await req.json();
        const push = (auth: string, commands: unknown[]) =>
          s
            .handle(
              new Request(req.url, {
                method: "POST",
                headers: { authorization: auth, "content-type": "application/json" },
                body: JSON.stringify({ ...body, commands }),
              }),
            )
            .then((r) => r.json());
        const [head, ...rest] = body.commands;
        const first = await push("Bearer cat", [head]);
        if (!rest.length) return Response.json(first);
        const others = await push("Bearer ann", rest);
        return Response.json({ results: [...first.results, ...others.results] });
      },
    ],
    [
      "a write hook checked before replays",
      "write permission",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/push") || req.headers.get("authorization") !== "Bearer cat")
          return s.handle(req);
        const body = await req.json();
        return Response.json({
          results: body.commands.map((c: { id: string }) => ({
            id: c.id,
            status: "rejected",
            code: "permission_denied",
          })),
        });
      },
    ],
    [
      "a pull that ignores limit",
      "since",
      (s) =>
        fetcher(s, async (req, res) => {
          const url = new URL(req.url);
          if (!url.pathname.endsWith("/pull") || !url.searchParams.has("limit")) return res;
          url.searchParams.delete("limit");
          return s.handle(new Request(url, req));
        }),
    ],
    [
      "a push that runs replays again",
      "replayed command ids",
      (s) => {
        const seen = new Set<string>();
        return async (input, init) => {
          const req = new Request(input, init);
          // Writers only: a read-only caller's replay belongs to the write permission check.
          if (!req.url.endsWith("/push") || req.headers.get("authorization") === "Bearer cat")
            return s.handle(req);
          const body = await req.json();
          const ids = body.commands.map((c: { id: string }) => c.id);
          // A command id seen before runs again under a fresh one.
          for (const c of body.commands) {
            if (seen.has(c.id)) c.id = crypto.randomUUID();
            else seen.add(c.id);
          }
          const res = await s.handle(new Request(req.url, { ...init, body: JSON.stringify(body) }));
          if (res.status !== 200) return res;
          const out = await res.json();
          out.results.forEach((r: { id: string }, i: number) => (r.id = ids[i]));
          return Response.json(out);
        };
      },
    ],
    [
      "a push that ignores base versions",
      "version conflicts",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/push")) return s.handle(req);
        const body = await req.json();
        for (const c of body.commands) delete c.base_versions;
        return s.handle(new Request(req.url, { ...init, body: JSON.stringify(body) }));
      },
    ],
    [
      "an adapter that skips the read hook",
      ["scope isolation", "on-demand fetch"],
      () => fetcher(createDemoServer({ canRead: () => true })),
    ],
    [
      "an adapter that skips the write hook",
      "write permission",
      () => fetcher(createDemoServer({ canWrite: () => true })),
    ],
    [
      "a pull that answers unseen rows as tombstones",
      "filtered pull",
      // Past a bootstrap: a bootstrap's tombstones belong to the revoked row check.
      (s) =>
        fetcher(s, async (req, res) => {
          if (!Number(new URL(req.url).searchParams.get("since") ?? 0)) return res;
          return editOthersPull(s, async (body, asAnn) => {
            const seen = new Set(body.rows.map((r) => r.id));
            for (const { kind, id, version } of (await asAnn()).rows)
              if (!seen.has(id)) body.deleted.push({ kind, id, version });
          })(req, res);
        }),
    ],
    [
      "a bootstrap that answers hidden rows as tombstones",
      "revoked row",
      (s) =>
        fetcher(s, async (req, res) => {
          const since = Number(new URL(req.url).searchParams.get("since") ?? 0);
          if (since > 0) return res;
          return editOthersPull(s, async (body, asAnn) => {
            const seen = new Set(body.rows.map((r) => r.id));
            for (const { kind, id, version } of (await asAnn()).rows)
              if (!seen.has(id)) body.deleted.push({ kind, id, version });
          })(req, res);
        }),
    ],
    [
      "a pull that sends no tombstones to other readers",
      "revoked row",
      (s) =>
        fetcher(
          s,
          editOthersPull(s, (body) => void (body.deleted = [])),
        ),
    ],
    [
      "a revoke that resets the whole scope",
      "revoked row",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        const hides =
          req.url.endsWith("/push") && (await req.clone().text()).includes("notes.hide");
        const res = await s.handle(req);
        if (hides) s.bumpEpoch("a");
        return res;
      },
    ],
    [
      "a visibility hook that never grants a row it once hid",
      "granted row",
      () => fetcher(createDemoServer({ canSee: stickyHides() })),
    ],
    [
      "a push that runs commands as a user who sees every row",
      "unseen row write",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/push") || req.headers.get("authorization") !== "Bearer dan")
          return s.handle(req);
        const headers = new Headers(req.headers);
        headers.set("authorization", "Bearer ann");
        return s.handle(new Request(req.url, { method: "POST", headers, body: await req.text() }));
      },
    ],
    [
      "a denial that hands back the row's current version",
      "unseen row write",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        const res = await s.handle(req.clone());
        if (!req.url.endsWith("/push") || res.status !== 200) return res;
        const { commands } = await req.json();
        const out = await res.json();
        out.results.forEach((r: Record<string, unknown>, i: number) => {
          const based = commands[i].base_versions;
          if (r.code === "permission_denied" && based?.length)
            r.result = { current: [{ ...based[0], version: 1 }] };
        });
        return Response.json(out);
      },
    ],
    [
      "a push that runs every command of an oversized batch",
      "batch too large",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/push")) return s.handle(req);
        const body = await req.json();
        const results = [];
        for (let i = 0; i < body.commands.length; i += MAX_PUSH_COMMANDS) {
          const commands = body.commands.slice(i, i + MAX_PUSH_COMMANDS);
          const res = await s.handle(
            new Request(req.url, { ...init, body: JSON.stringify({ ...body, commands }) }),
          );
          if (res.status !== 200) return res;
          results.push(...(await res.json()).results);
        }
        return Response.json({ results });
      },
    ],
    [
      "a push over the byte limit answered 400",
      "batch too large",
      (s) =>
        fetcher(s, async (req, res) =>
          res.status === 413 && (await req.text()).length > MAX_PUSH_BYTES
            ? Response.json({ error: { code: "invalid_request", message: "x" } }, { status: 400 })
            : res,
        ),
    ],
    [
      "a pull that crashes on a malformed query",
      ["windowed bootstrap", "invalid input"],
      (s) => fetcher(s, crashOn400("/pull")),
    ],
    [
      "a push that crashes on a malformed body",
      "invalid input",
      (s) => fetcher(s, crashOn400("/push")),
    ],
    [
      "a stream that crashes on a malformed query",
      "invalid input",
      (s) => fetcher(s, crashOn400("/stream")),
    ],
    [
      "an unknown command that rejects its whole batch",
      "unknown command",
      (s) =>
        fetcher(s, async (req, res) => {
          if (!req.url.endsWith("/push") || res.status !== 200) return res;
          const body = await res.json();
          const unknown = body.results.some((r: { code?: string }) => r.code === "unknown_command");
          if (!unknown) return Response.json(body);
          return Response.json({
            results: body.results.map(({ id }: { id: string }) => ({
              id,
              status: "rejected",
              code: "unknown_command",
            })),
          });
        }),
    ],
    [
      "an unknown command rejected as invalid_args",
      "unknown command",
      (s) =>
        fetcher(s, async (req, res) => {
          if (!req.url.endsWith("/push") || res.status !== 200) return res;
          const body = await res.json();
          for (const r of body.results) if (r.code === "unknown_command") r.code = "invalid_args";
          return Response.json(body);
        }),
    ],
    [
      "a pull that ignores the limit cap",
      "limit cap",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (
          !url.pathname.endsWith("/pull") ||
          Number(url.searchParams.get("limit")) <= MAX_PULL_LIMIT
        )
          return s.handle(req);
        // Every page up to the end, as one answer.
        url.searchParams.set("limit", String(MAX_PULL_LIMIT));
        let page = await (await s.handle(new Request(url, req))).json();
        const all = { ...page, rows: [...page.rows], deleted: [...page.deleted] };
        while (page.has_more) {
          url.searchParams.set("since", String(page.seq));
          page = await (await s.handle(new Request(url, req))).json();
          all.rows.push(...page.rows);
          all.deleted.push(...page.deleted);
          Object.assign(all, { seq: page.seq, has_more: false });
        }
        return Response.json(all);
      },
    ],
    [
      "a stream that only sends its opening event",
      "stream poke",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        const res = await s.handle(req);
        if (!new URL(req.url).pathname.endsWith("/stream") || res.status !== 200) return res;
        const reader = res.body!.getReader();
        const first = await reader.read();
        return new Response(
          new ReadableStream({
            start: (c) => void c.enqueue(first.value),
            cancel: () => reader.cancel(),
          }),
          res,
        );
      },
    ],
    [
      "a stream that only follows its first scope",
      "stream poke",
      (s) => async (input, init) => {
        const url = new URL(new Request(input, init).url);
        const [first] = url.searchParams.getAll("scope");
        if (url.pathname.endsWith("/stream") && first) url.searchParams.set("scope", first);
        return s.handle(new Request(url, init));
      },
    ],
  ];

  broken.push(
    [
      "a bootstrap that ignores the window",
      "windowed bootstrap",
      (s) => async (input, init) => {
        const url = new URL(new Request(input, init).url);
        if (url.pathname.endsWith("/pull") && !Number(url.searchParams.get("since") ?? 0))
          url.searchParams.delete("windows");
        return s.handle(new Request(url, init));
      },
    ],
    [
      "a window that never takes a row back",
      "entering a window",
      () => fetcher(createDemoServer({ windows: stickyDone() })),
    ],
    [
      "a windowed pull that never says a row left",
      "leaving a window",
      (s) =>
        fetcher(
          s,
          editPartialPull("windows", (b) => void (b.deleted = [])),
        ),
    ],
    [
      "a windowed pull that tombstones only rows logged at or before since",
      "leaving a window",
      (s) =>
        fetcher(s, async (req, res) => {
          const url = new URL(req.url);
          const since = Number(url.searchParams.get("since") ?? 0);
          if (!url.searchParams.has("windows") || !since || res.status !== 200) return res;
          // The rows the log named up to `since`: what a client could have held before it.
          const early = new URL(url);
          for (const k of ["since", "epoch", "windows", "kinds"]) early.searchParams.delete(k);
          early.searchParams.set("limit", String(since));
          const before = (await (await s.handle(new Request(early, req))).json()) as {
            rows: { id: string }[];
            deleted: { id: string }[];
          };
          const ids = new Set([...before.rows, ...before.deleted].map((r) => r.id));
          const body = await res.json();
          body.deleted = body.deleted.filter((r: { id: string }) => ids.has(r.id));
          return Response.json(body);
        }),
    ],
    [
      "a fetch that skips the row hook",
      "on-demand fetch",
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/fetch") || req.headers.get("authorization") !== "Bearer dan")
          return s.handle(req);
        const headers = new Headers(req.headers);
        headers.set("authorization", "Bearer ann");
        return s.handle(new Request(req.url, { method: "POST", headers, body: await req.text() }));
      },
    ],
    [
      "a fetch whose rows a pull never updates",
      "on-demand fetch",
      (s) =>
        fetcher(
          s,
          editPartialPull("kinds", (b) => void (b.rows = [])),
        ),
    ],
    [
      "a pull that sends every kind",
      "unasked kind",
      (s) => async (input, init) => {
        const url = new URL(new Request(input, init).url);
        if (url.pathname.endsWith("/pull")) url.searchParams.delete("kinds");
        return s.handle(new Request(url, init));
      },
    ],
  );

  broken.push(
    [
      "a log that keeps an entry per change, not per row",
      "compacted bootstrap",
      (s) => everyEntry()(s),
    ],
    [
      "a log that drops a tombstone once a later change lands",
      "delete while behind",
      afterPush((snap) => {
        snap.log = snap.log.filter(
          (e) =>
            e.for !== undefined ||
            snap.rows.get(`${e.kind}:${e.id}`)?.data !== null ||
            e.seq === snap.seq,
        );
      }),
    ],
    [
      "a server that forgets its tombstone horizon",
      "tombstone horizon",
      afterPush((snap) => void (snap.horizon = 0)),
    ],
  );

  it.each(broken)("fails against %s", async (_, check, make) => {
    const results = await runConformance(BASE, {
      fetch: make(createDemoServer()),
      streamTimeoutMs: 300,
    });
    expect(failed(results)).toEqual([check].flat());
  });
});
