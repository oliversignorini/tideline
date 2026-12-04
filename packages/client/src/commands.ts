// Commands and local appliers (D6, D10): a command runs its applier locally for the instant
// result, then waits in the outbox. The view is always synced rows with every live command
// re-applied on top, in order (docs/protocol.md, "The outbox"), so a rejection rolls back and a
// pull rebases by rebuilding it.
import type { Row, RowRef, Scope, Uuid } from "@tideline/protocol";

import type { Outbox, OutboxEntry } from "./outbox.ts";
import type { LocalStore } from "./store.ts";

/**
 * How a client holds a kind (docs/protocol.md, "Partial pull" and "Loading"). Eager, the
 * default: every row. Windowed: the rows in the server's windows named here. On demand: only
 * what a read asked for by key, at most `max` rows (default 1000). Eager and windowed kinds bootstrap in
 * `priority` order, lowest first.
 */
export type Load =
  | { mode?: "eager"; priority?: number }
  | { mode: "windowed"; windows: string[]; priority?: number }
  | { mode: "on_demand"; max?: number };

/** A collection definition: the row data of one kind, typed only (the server still decides),
 * and how it loads. */
export interface CollectionDef<Data extends object = Record<string, unknown>> {
  readonly data?: Data;
  readonly load?: Load;
}
/** Defines a collection whose rows hold `Data`: `{ note: collection<Note>() }`. */
export const collection = <Data extends object>(load?: Load): CollectionDef<Data> =>
  load ? { load } : {};
/** An app's collection definitions, by kind. */
export type Collections = Record<string, CollectionDef<object>>;
/** The row data a collection definition gives its kind. */
export type DataOf<C extends Collections, Kind extends keyof C> = NonNullable<C[Kind]["data"]>;

/** The reference server's handler transaction, less `user`: the client doesn't know it.
 * Typed by the app's collection definitions, so an applier writes what they say. */
export interface ApplierTx<C extends Collections = Record<string, CollectionDef>> {
  scope: Scope;
  get<Kind extends keyof C & string>(
    kind: Kind,
    id: string,
  ): { version: number; data: DataOf<C, Kind> } | undefined;
  put<Kind extends keyof C & string>(kind: Kind, id: string, data: DataOf<C, Kind>): void;
  delete(kind: keyof C & string, id: string): void;
}

/** Throws to refuse the command; its writes then show nothing. Re-run on every rebuild, so
 * it must be pure: everything from `tx` and `args` (generate ids before `run`). `Args` types
 * the command for the React bindings; the server still validates what it receives. */
export type Applier<
  Args = Record<string, unknown>,
  C extends Collections = Record<string, CollectionDef>,
> = (tx: ApplierTx<C>, args: Args) => unknown;

/** Any applier, whatever collections and args it is typed with: what `openCommands` takes. */
export type AnyApplier = Applier<never, never>;

export interface Commands {
  /** Shows the result at once and queues the command; the promise gives its id once it is
   * on disk. Rejects, queuing nothing, for an unknown name or an applier that throws. A
   * failed disk write also rejects, but the command stays queued in memory (see Outbox).
   * `base_versions` asks the server for a version check; without it last write wins (D10). */
  run(
    scope: Scope,
    name: string,
    args: Record<string, unknown>,
    options?: { base_versions?: RowRef[] },
  ): Promise<Uuid>;
  /** Rebuilds the view. Call after a pull or any outbox change that settles commands. */
  rebase(): void;
}

// protocol.schema.json's Command.name.
const COMMAND_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

// Still shown: not yet answered, or accepted but not yet in a pulled server state.
const LIVE = new Set<OutboxEntry["state"]>(["queued", "sent", "accepted"]);

export function openCommands({
  store,
  outbox,
  appliers,
}: {
  store: LocalStore;
  outbox: Outbox;
  appliers: Record<string, AnyApplier>;
}): Commands {
  // shortcut: every rebuild replays the whole live outbox; fine for a few hundred commands,
  // apply incrementally on run if outboxes grow past that.
  /**
   * Throws if `strict`, the command being run, fails to apply. If it failed having read a row
   * the client may not hold, returns those rows' kinds as `unsure` instead.
   */
  function replay(entries: readonly OutboxEntry[], strict?: OutboxEntry) {
    const pending = new Map<string, Map<string, Row | null>>();
    let unsure: string[] = [];
    // The kinds of the rows an applier read that the client may not hold: not all on hand.
    let missed = new Set<string>();
    const read = (kind: string, id: string) => {
      const row = pending.get(kind)?.get(id);
      if (row !== undefined) return row ?? undefined;
      const synced = store.synced(kind, id);
      if (!synced && !store.complete(kind)) missed.add(kind);
      return synced;
    };
    for (const entry of entries) {
      missed = new Set();
      const { scope, command } = entry;
      // One command's writes land together or not at all.
      const writes = new Map<string, Map<string, Row | null>>();
      const write = (kind: string, id: string, row: Row | null) => {
        let rows = writes.get(kind);
        if (!rows) writes.set(kind, (rows = new Map()));
        rows.set(id, row);
      };
      const current = (kind: string, id: string) => {
        const row = writes.get(kind)?.get(id);
        return row === undefined ? read(kind, id) : (row ?? undefined);
      };
      const tx: ApplierTx = {
        scope,
        get(kind, id) {
          const row = current(kind, id);
          return row && { version: row.version, data: structuredClone(row.data) };
        },
        // A local row keeps the version it was based on; 0 for one the server hasn't seen.
        put: (kind, id, data) =>
          write(kind, id, {
            kind,
            id,
            version: current(kind, id)?.version ?? 0,
            data: structuredClone(data),
          }),
        delete: (kind, id) => write(kind, id, null),
      };
      try {
        const applier = appliers[command.name];
        if (!applier) throw new Error(`No applier for command "${command.name}".`);
        // Typed by the app's own definitions; the server validates what it receives.
        applier(tx as never, structuredClone(command.args) as never);
      } catch (error) {
        // On a rebuild the server decides: a command that no longer applies shows nothing.
        // So does one that read a row the client doesn't hold: it still goes (docs/protocol.md,
        // "Loading").
        if (entry === strict && !missed.size) throw error;
        if (entry === strict) unsure = [...missed];
        continue;
      }
      for (const [kind, rows] of writes) {
        let into = pending.get(kind);
        if (!into) pending.set(kind, (into = new Map()));
        for (const [id, row] of rows) into.set(id, row);
      }
    }
    return { pending, unsure };
  }

  const live = () => outbox.all().filter((e) => LIVE.has(e.state));
  const rebase = () => store.setPending(replay(live()).pending);

  rebase(); // commands queued before a reload show again
  store.onLoad(rebase); // a kind read from disk: its synced rows are what commands build on
  return {
    rebase,
    async run(scope, name, args, { base_versions } = {}) {
      // The server refuses the whole push holding a malformed name (400), so refuse it here.
      if (!COMMAND_NAME.test(name) || name.length > 64)
        throw new Error(`"${name}" is not a command name.`);
      const command = { id: uuidv7(), name, args, ...(base_versions && { base_versions }) };
      const entry: OutboxEntry = { scope, command, state: "queued" };
      let replayed = replay([...live(), entry], entry);
      // A kind still on its way from disk may turn out held in full: then the throw stands.
      if (replayed.unsure.length) {
        await Promise.all(replayed.unsure.map((kind) => store.load(kind).catch(() => {})));
        replayed = replay([...live(), entry], entry);
      }
      store.setPending(replayed.pending);
      await outbox.update((queue) => [...queue, entry]);
      return entry.command.id;
    },
  };
}

/** A UUIDv7 (RFC 9562): 48-bit millisecond time, then random bits (D11). */
function uuidv7(): Uuid {
  const b = crypto.getRandomValues(new Uint8Array(16));
  const ms = Date.now();
  for (let i = 0; i < 6; i++) b[i] = Math.floor(ms / 2 ** (8 * (5 - i))) & 0xff;
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
