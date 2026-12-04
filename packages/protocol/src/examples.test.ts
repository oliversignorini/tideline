import { readFileSync } from "node:fs";

import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { schema } from "./index";

const doc = readFileSync(new URL("../../../docs/protocol.md", import.meta.url), "utf8");

// Every ```json block in the doc names the $def it is an example of: ```json PullResponse
const examples = [...doc.matchAll(/^```json(.*)\n([\s\S]*?)^```$/gm)].map((m) => ({
  def: (m[1] ?? "").trim(),
  body: m[2] ?? "",
}));

const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(schema);
const validate = (def: string, value: unknown) => {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${def}`);
  if (!check) throw new Error(`no $def ${def}`);
  return check(value) ? null : check.errors;
};

// The wire messages, each of which the doc must show at least once.
const MESSAGES = [
  "PullQuery",
  "PullResponse",
  "PushRequest",
  "PushResponse",
  "StreamEvent",
  "FetchRequest",
  "FetchResponse",
  "ErrorResponse",
];

describe("docs/protocol.md", () => {
  it("has examples, each naming a schema", () => {
    expect(examples.length).toBeGreaterThan(0);
    for (const { def } of examples) expect(Object.keys(schema.$defs)).toContain(def);
  });

  it("shows every wire message", () => {
    const shown = new Set(examples.map((e) => e.def));
    for (const def of MESSAGES) expect(shown).toContain(def);
  });

  it.each(examples.map((e, i) => [i + 1, e.def, e.body] as const))(
    "example %i validates against %s",
    (_, def, body) => {
      expect(validate(def, JSON.parse(body))).toBeNull();
    },
  );
});

// Proves the schemas reject things, so the examples passing means something.
describe("schema", () => {
  const command = {
    id: "0193a5e2-7c1a-7b3e-9f00-5a1d2c3b4e5f",
    name: "notes.rename",
    args: { title: "x" },
  };

  it("rejects a command without an id", () => {
    expect(validate("Command", { name: command.name, args: command.args })).not.toBeNull();
  });

  it("rejects an id that is not a UUID", () => {
    expect(validate("Command", { ...command, id: "42" })).not.toBeNull();
  });

  it("rejects an unknown receipt status", () => {
    expect(validate("Receipt", { id: command.id, status: "done" })).not.toBeNull();
  });

  it("requires seq on an accepted receipt", () => {
    expect(validate("Receipt", { id: command.id, status: "accepted" })).not.toBeNull();
    expect(validate("Receipt", { id: command.id, status: "accepted", seq: 3 })).toBeNull();
    expect(
      validate("Receipt", { id: command.id, status: "rejected", code: "x", seq: 3 }),
    ).not.toBeNull();
  });

  it("rejects an empty epoch", () => {
    expect(validate("PullQuery", { scope: "s", since: 3, epoch: "" })).not.toBeNull();
  });

  it("accepts a limit over the cap, which the server clamps", () => {
    expect(validate("PullQuery", { scope: "s", limit: 4000 })).toBeNull();
    expect(validate("PullQuery", { scope: "s", limit: 0 })).not.toBeNull();
  });

  it("rejects unknown fields on a pull response", () => {
    const page = { scope: "s", seq: 0, epoch: "e", has_more: false, reset: false };
    expect(validate("PullResponse", { ...page, rows: [], deleted: [] })).toBeNull();
    expect(validate("PullResponse", { ...page, rows: [], deleted: [], extra: 1 })).not.toBeNull();
  });
});
