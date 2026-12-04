// The wire shapes of docs/protocol.md. Keep these, protocol.schema.json and the doc in step.
import schemaJson from "./protocol.schema.json" with { type: "json" };

/** protocol.schema.json. Typed here so the published `.d.ts` never imports the JSON:
 * tsc drops the `with { type: "json" }` attribute from declarations. */
export const schema: { $id: string; $defs: Record<string, object> } & Record<string, unknown> =
  schemaJson;

/** A UUID string. Created rows use UUIDv7; command ids too (D11). */
export type Uuid = string;
/** Whatever the host app isolates by: an org, a project, a household (D8). */
export type Scope = string;

/** A row's identity at one version. Also a tombstone, and a command's base version. */
export interface RowRef {
  kind: string;
  id: Uuid;
  version: number;
}

export interface Row extends RowRef {
  data: Record<string, unknown>;
}

export type Tombstone = RowRef;

/** `GET {base}/pull`, as query parameters. */
export interface PullQuery {
  scope: Scope;
  since?: number;
  epoch?: string;
  limit?: number;
  /** A partial pull (either set): every row of these kinds. */
  kinds?: string[];
  /** A partial pull: rows in these windows, as `kind.window`. */
  windows?: string[];
}

export interface PullResponse {
  scope: Scope;
  /** Send back as `since`. */
  seq: number;
  /** Send back as `epoch`. */
  epoch: string;
  /** More changes wait past `seq`: pull again now. */
  has_more: boolean;
  /** Drop the scope's local copy, then keep this page and the ones after it. */
  reset: boolean;
  rows: Row[];
  deleted: Tombstone[];
}

export interface Command {
  id: Uuid;
  name: string;
  args: Record<string, unknown>;
  /** Rows the command was based on; a mismatch is `conflicted`. Absent: last write wins. */
  base_versions?: RowRef[];
}

/** `POST {base}/push`. */
export interface PushRequest {
  scope: Scope;
  commands: Command[];
}

export type ReceiptStatus = "accepted" | "rejected" | "conflicted";

export type Receipt =
  | { id: Uuid; status: "accepted"; seq: number; result?: Record<string, unknown> }
  | {
      id: Uuid;
      status: "rejected" | "conflicted";
      code: string;
      message?: string;
      result?: Record<string, unknown>;
    };

export interface PushResponse {
  results: Receipt[];
}

/** One key of a fetch: a row by id, or every row of a kind whose `data[field]` is `value`. */
export type FetchKey =
  { kind: string; id: Uuid } | { kind: string; field: string; value: string | number | boolean };

/** `POST {base}/fetch`: rows of a kind held on demand. */
export interface FetchRequest {
  scope: Scope;
  keys: FetchKey[];
}

export interface FetchResponse {
  scope: Scope;
  /** The scope's position when the rows were read. */
  seq: number;
  epoch: string;
  rows: Row[];
}

/** The `data` of a `seq` event on `GET {base}/stream`. */
export interface StreamEvent {
  scope: Scope;
  seq: number;
  epoch: string;
}

/** A push's limits. A command whose push alone is over MAX_PUSH_BYTES is `command_too_large`. */
export const MAX_PUSH_COMMANDS = 200;
export const MAX_PUSH_BYTES = 1024 * 1024;
/** A pull's largest page: a bigger `limit` is read as this. */
export const MAX_PULL_LIMIT = 2000;
/** A fetch's most keys. */
export const MAX_FETCH_KEYS = 100;

/**
 * The wire protocol's version (docs/protocol.md, "Versions"): an integer, separate from the
 * package version, that changes only when the wire format or a rule does.
 */
export const PROTOCOL_VERSION = 1;
/** The request header that carries PROTOCOL_VERSION on pull, push and stream. */
export const PROTOCOL_HEADER = "tideline-protocol";

export type ErrorCode =
  | "unauthenticated"
  | "scope_forbidden"
  | "invalid_request"
  | "batch_too_large"
  | "protocol_mismatch"
  | "internal_error";

export interface ErrorResponse {
  /** `supported`: on `protocol_mismatch`, the protocol versions the server speaks. */
  error: { code: ErrorCode; message: string; supported?: number[] };
}

export type OutboxState = "queued" | "sent" | "accepted" | "rejected" | "conflicted" | "superseded";
