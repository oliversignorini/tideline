import { expect, it } from "vitest";

import { demoConfig } from "./config";

it("defaults to the reference server's demo user, through the dev proxy", () => {
  expect(demoConfig("")).toEqual({
    user: "ann",
    scope: "a",
    device: "",
    url: "/api",
    schemaHash: "1",
    headers: { authorization: "Bearer ann" },
  });
  expect(demoConfig("?user=bob&scope=b").headers).toEqual({ authorization: "Bearer bob" });
});

it("points at any adapter: its base URL, schema hash and authorization", () => {
  const config = demoConfig(
    "?user=bob&url=http://127.0.0.1:8000/sync&schema=abc&auth=Token%20s3cret",
  );
  expect(config).toMatchObject({
    url: "http://127.0.0.1:8000/sync",
    schemaHash: "abc",
    headers: { authorization: "Token s3cret" },
  });
  expect(demoConfig("?auth=").headers).toEqual({}); // none: the adapter reads a cookie
});
