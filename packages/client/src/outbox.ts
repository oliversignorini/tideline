// The outbox (docs/protocol.md, "The outbox"): pure state transitions, ported from
// sireline's queue.ts, and a copy of the queue persisted through a Storage.
//
// Never lie about state: a command is "accepted" (shown as synced) only when the
// server's receipt says so. A push that fails on the way leaves its commands "sent";
// they go again next sync and the server's receipts make the replay harmless.
import type { Command, OutboxState, Receipt, Scope } from "@tideline/protocol";

import type { Storage } from "./storage.ts";

export interface OutboxEntry {
  scope: Scope;
  command: Command;
  state: OutboxState;
  /** Why it was rejected or conflicted. */
  code?: string;
  message?: string;
  /** What the server did, from its receipt. */
  result?: Record<string, unknown>;
  /** An accepted receipt's seq: the entry is dropped once a pull reaches it. */
  seq?: number;
}

/** What the next push sends: new commands, and any the server never answered. */
export function sendable(queue: readonly OutboxEntry[]): OutboxEntry[] {
  return queue.filter((e) => e.state === "queued" || e.state === "sent");
}

export function markSent(queue: readonly OutboxEntry[], ids: string[]): OutboxEntry[] {
  const sending = new Set(ids);
  return queue.map((e) =>
    sending.has(e.command.id) && e.state === "queued" ? { ...e, state: "sent" } : e,
  );
}

export function applyReceipts(queue: readonly OutboxEntry[], receipts: Receipt[]): OutboxEntry[] {
  const byId = new Map(receipts.map((r) => [r.id, r]));
  return queue.map((e) => {
    const receipt = byId.get(e.command.id);
    // Only a sent command can be answered (docs/protocol.md, "The outbox").
    if (!receipt || e.state !== "sent") return e;
    const { result } = receipt;
    return receipt.status === "accepted"
      ? { ...e, state: "accepted", seq: receipt.seq, result }
      : { ...e, state: receipt.status, code: receipt.code, message: receipt.message, result };
  });
}

/** Rejects unanswered commands the server will never answer: a 400 or 403 for their push,
 * or too large to send (docs/protocol.md, "Errors"). */
export function reject(queue: readonly OutboxEntry[], ids: string[], code: string): OutboxEntry[] {
  const rejecting = new Set(ids);
  return queue.map((e) =>
    rejecting.has(e.command.id) && (e.state === "queued" || e.state === "sent")
      ? { ...e, state: "rejected", code }
      : e,
  );
}

/** After a pull of `scope` reached `seq`: drop the accepted commands server state now
 * carries. A reset passes Infinity: the fresh copy holds whatever of them survived. */
export function acknowledge(queue: readonly OutboxEntry[], scope: Scope, seq: number) {
  return queue.filter((e) => !(e.state === "accepted" && e.scope === scope && e.seq! <= seq));
}

/** Replace a held or unsent command with a corrected one under a new id. The old one
 * is kept, marked superseded; the new one waits for the next push. */
export function supersede(
  original: OutboxEntry,
  changes: Partial<Omit<Command, "id">> & { id: string },
): [OutboxEntry, OutboxEntry] {
  if (original.state === "sent") {
    throw new Error("Still sending: wait for the server's answer before changing it.");
  }
  if (original.state === "accepted" || original.state === "superseded") {
    throw new Error(`An ${original.state} command can't be replaced.`);
  }
  return [
    { ...original, state: "superseded" },
    { scope: original.scope, command: { ...original.command, ...changes }, state: "queued" },
  ];
}

/** Drop a command a person decided was wrong. It stays, superseded by nothing. */
export function discard(original: OutboxEntry): OutboxEntry {
  if (original.state === "sent" || original.state === "accepted") {
    throw new Error("Only a command the server hasn't taken can be discarded.");
  }
  return { ...original, state: "superseded" };
}

export function counts(queue: readonly OutboxEntry[]) {
  const tally = { queued: 0, sent: 0, accepted: 0, conflicted: 0, rejected: 0 };
  for (const e of queue) if (e.state !== "superseded") tally[e.state]++;
  return tally;
}

export interface Outbox {
  /** The queue, oldest first. The same array until an update. */
  all(): readonly OutboxEntry[];
  /** Applies a transition at once; the promise settles when it is on disk. If the
   * write rejects, memory stays ahead of disk until the next update succeeds. */
  update(transition: (queue: readonly OutboxEntry[]) => OutboxEntry[]): Promise<void>;
  /** Called after every update, before it is on disk. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

// shortcut: the whole queue is one value, rewritten on every update, so order and
// atomicity come free; key it per command if outboxes grow past a few hundred entries.
// Single writer per database: each update overwrites the queue with this tab's copy,
// so two tabs writing would drop each other's commands. Only the syncing tab (D13, tabs.ts)
// may open it, or make update a read-modify-write inside one transaction.
const KEY = "queue";

export async function openOutbox(storage: Storage): Promise<Outbox> {
  let queue: readonly OutboxEntry[] = (await storage.get<OutboxEntry[]>("outbox", KEY)) ?? [];
  const listeners = new Set<() => void>();
  return {
    all: () => queue,
    update(transition) {
      queue = transition(queue);
      const saved = storage.write([{ type: "put", store: "outbox", key: KEY, value: queue }]);
      for (const listener of listeners) {
        // One broken subscriber must not hide the change from the rest or lose a save.
        try {
          listener();
        } catch (error) {
          console.error(error);
        }
      }
      return saved;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
