// The conformance suite passes against the reference server and fails when one rule is broken.
import { describe, expect, it } from "vitest";

import { runConformance, type CheckResult } from "./conformance.ts";
import { createDemoServer, notesCommands } from "./demo.ts";
import { MAX_PULL_LIMIT, MAX_PUSH_BYTES, MAX_PUSH_COMMANDS } from "./index.ts";
import type { ReferenceServer } from "./server.ts";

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
      "batch too large",
      "invalid input",
      "unknown command",
      "limit cap",
      "stream poke",
    ]);
  });

  it("passes over a real port", async () => {
    const http = await createDemoServer().listen(0);
    try {
      expect(failed(await runConformance(http.url))).toEqual([]);
    } finally {
      await http.close();
    }
  });

  const broken: [string, string, (server: ReferenceServer) => typeof fetch][] = [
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
      "tombstones",
      (s) =>
        fetcher(
          s,
          editPull((b) => (b.deleted = [])),
        ),
    ],
    [
      "a pull that never resets",
      "epoch reset",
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
      "scope isolation",
      () => fetcher(createDemoServer({ canRead: () => true })),
    ],
    [
      "an adapter that skips the write hook",
      "write permission",
      () => fetcher(createDemoServer({ canWrite: () => true })),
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
      "invalid input",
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
      (s) => async (input, init) => {
        const req = new Request(input, init);
        if (!req.url.endsWith("/push")) return s.handle(req);
        const body = await req.clone().json();
        const known = (c: { name: string }) => Object.hasOwn(notesCommands, c.name);
        if (body.commands.every(known)) return s.handle(req);
        return Response.json({
          results: body.commands.map((c: { id: string }) => ({
            id: c.id,
            status: "rejected",
            code: "unknown_command",
          })),
        });
      },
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

  it.each(broken)("fails against %s", async (_, check, make) => {
    const results = await runConformance(BASE, {
      fetch: make(createDemoServer()),
      streamTimeoutMs: 300,
    });
    expect(failed(results)).toEqual([check]);
  });
});
