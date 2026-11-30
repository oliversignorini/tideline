// Many tabs (D13): of the tabs sharing a database, the one holding a Web Lock syncs and is
// the only one writing to disk. The others follow over a BroadcastChannel: the leader sends
// them every row and outbox change, they send it their commands. When the leader closes, the
// browser frees the lock and a waiting tab takes over, rereading disk first: the old leader
// may have written what it never got to broadcast.
import type { Row, RowRef, Scope } from "@tideline/protocol";

import { openCommands, type Applier, type Commands } from "./commands";
import { openOutbox, type Outbox, type OutboxEntry } from "./outbox";
import { openIndexedDbStorage, type Storage } from "./storage";
import { openLocalStore, type LocalStore } from "./store";
import { openSync, type Network, type Sync } from "./sync";

export interface Client {
  /** What the app reads. */
  store: LocalStore;
  /** What the app writes through. In a follower, `run` settles once the leader has it on disk. */
  commands: Commands;
  /** Syncs now in the leader; a follower asks the leader and resolves at once. */
  sync(): Promise<void>;
  /** Whether this tab is the one syncing. */
  leading(): boolean;
  close(): void;
}

type Message =
  // leader → followers
  | { type: "rows"; put?: Row[]; delete?: RowRef[] }
  | { type: "outbox"; queue: readonly OutboxEntry[] }
  | { type: "ran"; ids: string[]; error?: string }
  | { type: "leader" }
  // follower → leader
  | { type: "run"; entries: OutboxEntry[] }
  | { type: "sync" };

/** Opens the database `name` and syncs it from whichever of its tabs leads. */
export async function openClient({
  name,
  schemaHash,
  appliers,
  url,
  scopes,
  headers,
  fetch,
  network,
}: {
  name: string;
  schemaHash: string;
  appliers: Record<string, Applier>;
  url: string;
  scopes: Scope[];
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  network?: Network;
}): Promise<Client> {
  const { locks } = navigator;
  let leading = false;
  let closed = false;
  let toDisk = true;
  // Open before reading disk, so nothing the leader sends meanwhile is missed.
  const channel = new BroadcastChannel(`tideline:${name}`);
  const early: Message[][] = [];
  channel.onmessage = ({ data }: MessageEvent<Message[]>) => early.push(data);
  const storage = await openIndexedDbStorage(name);
  const gated: Storage = {
    ...storage,
    write: (ops) => (toDisk ? storage.write(ops) : Promise.resolve()),
  };
  // One tab at a time checks the schema hash, so two tabs opening together can't clear what
  // the other just wrote. shortcut: tabs on two app versions still clear each other's copy
  // and the leader writes deltas over the cleared store (D14); fix when versions must share a browser.
  const base = await locks.request(`tideline:${name}:open`, () =>
    openLocalStore({ storage: gated, schemaHash }),
  );
  let queue = await openOutbox(gated);
  toDisk = false;

  // Everything sent in one tick goes as one message, so a pull's rows and its outbox change
  // land in a follower together and nothing shows a command twice.
  let batch: Message[] | undefined;
  const post = (message: Message) => {
    if (!batch) {
      batch = [];
      queueMicrotask(() => {
        if (!closed) channel.postMessage(batch);
        batch = undefined;
      });
    }
    batch.push(message);
  };

  // A follower's commands the leader hasn't confirmed on disk yet.
  const waiting = new Map<string, { entry: OutboxEntry; settle: (error?: string) => void }>();
  const answer = (ids: string[], error?: string) => {
    for (const id of ids) waiting.get(id)?.settle(error);
    for (const id of ids) waiting.delete(id);
    if (!error) return;
    // Never queued anywhere: take it out of this tab's view too.
    const failed = new Set(ids);
    void queue.update((q) => q.filter((e) => !failed.has(e.command.id)));
    commands.rebase();
  };

  const store: LocalStore = {
    ...base,
    write(change) {
      if (leading) post({ type: "rows", ...change });
      return base.write(change);
    },
  };

  const outbox: Outbox = {
    all: () => queue.all(),
    update(transition) {
      const before = queue.all();
      const next = transition(before);
      if (leading) {
        const saved = queue.update(() => next);
        post({ type: "outbox", queue: next });
        return saved;
      }
      // shortcut: a follower only appends (commands.run); changing queued commands
      // (supersede, discard) happens in the leading tab. Forward edits if a follower needs them.
      if (next.length < before.length || before.some((e, i) => next[i] !== e))
        return Promise.reject(new Error("Only the syncing tab changes queued commands."));
      const added = next.slice(before.length);
      void queue.update(() => next);
      post({ type: "run", entries: added });
      return Promise.all(
        added.map(
          (entry) =>
            new Promise<void>((resolve, reject) =>
              waiting.set(entry.command.id, {
                entry,
                settle: (error) => (error ? reject(new Error(error)) : resolve()),
              }),
            ),
        ),
      ).then(() => {});
    },
  };

  const commands = openCommands({ store, outbox, appliers });
  /** Set whenever this tab leads. */
  let loop: Promise<Sync> | undefined;
  const syncNow = () => loop?.then((l) => l.sync()) ?? Promise.resolve();

  const receive = (data: Message[]) => {
    for (const message of data) {
      if (leading) {
        if (message.type === "sync") void syncNow().catch(() => {});
        if (message.type !== "run") continue;
        const have = new Set(queue.all().map((e) => e.command.id));
        const ids = message.entries.map((e) => e.command.id);
        // A resend after a handover may repeat a command the leader already has.
        const fresh = message.entries.filter((e) => !have.has(e.command.id));
        outbox
          .update((q) => [...q, ...fresh])
          .then(
            () => post({ type: "ran", ids }),
            (error) => post({ type: "ran", ids, error: String(error) }),
          );
        commands.rebase();
        continue;
      }
      if (message.type === "rows") void base.write({ put: message.put, delete: message.delete });
      if (message.type === "outbox") {
        // Keep this tab's own commands the leader hasn't taken yet.
        const ids = new Set(message.queue.map((e) => e.command.id));
        const own = [...waiting.values()].map((w) => w.entry).filter((e) => !ids.has(e.command.id));
        void queue.update(() => [...message.queue, ...own]);
        commands.rebase();
      }
      if (message.type === "ran") answer(message.ids, message.error);
      // A new leader missed what was sent to the old one.
      if (message.type === "leader" && waiting.size)
        post({ type: "run", entries: [...waiting.values()].map((w) => w.entry) });
    }
  };
  channel.onmessage = ({ data }: MessageEvent<Message[]>) => receive(data);
  for (const data of early) receive(data);

  async function lead() {
    // Disk holds the old leader's last word, broadcast or not (it closed or crashed mid-tick).
    // Followers' commands sent meanwhile are lost to the channel; they resend on "leader".
    await base.reload();
    queue = await openOutbox(gated);
    leading = toDisk = true;
    const onDisk = new Set(queue.all().map((e) => e.command.id));
    const own = [...waiting.values()].map((w) => w.entry).filter((e) => !onDisk.has(e.command.id));
    const saved = queue.update((q) => [...q, ...own]);
    commands.rebase();
    for (const { settle } of waiting.values())
      saved.then(
        () => settle(),
        (e) => settle(String(e)),
      );
    waiting.clear();
    post({ type: "leader" });
    post({ type: "outbox", queue: queue.all() });
    loop = openSync({
      url,
      scopes,
      headers,
      storage: gated,
      store,
      outbox,
      commands,
      fetch,
      network,
    });
    try {
      await loop;
    } catch (error) {
      // Give the lock up, and stop writing, so another tab can lead.
      leading = toDisk = false;
      loop = undefined;
      console.error(error);
      throw error;
    }
  }

  const closing = new AbortController();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  locks
    .request(`tideline:${name}`, { signal: closing.signal }, async () => {
      await lead();
      await held;
    })
    .catch(() => {}); // aborted by close() while waiting, or lead() failed (logged)

  return {
    store,
    commands,
    sync() {
      if (leading) return syncNow();
      post({ type: "sync" });
      return Promise.resolve();
    },
    leading: () => leading,
    close() {
      // The last tick's changes, before the lock goes.
      if (batch) channel.postMessage(batch);
      closed = true;
      leading = toDisk = false;
      answer([...waiting.keys()], "The client closed before the syncing tab took the command.");
      closing.abort();
      release();
      void loop?.then((l) => l.close()).catch(() => {});
      channel.close();
      storage.close();
    },
  };
}
