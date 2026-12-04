import { describe, expect, it } from "vitest";

import { drivers } from "./test-fixture/drivers";

describe.each(drivers)("$name storage", (driver) => {
  it("refuses a put of undefined, writing nothing of the batch", async () => {
    const storage = await driver.open(`storage-undefined-${driver.name}`);
    await expect(
      storage.write([
        { type: "put", store: "meta", key: "a", value: 1 },
        { type: "put", store: "meta", key: "b", value: undefined },
      ]),
    ).rejects.toThrow("can't store undefined at meta/b");
    expect(await storage.get("meta", "a")).toBeUndefined();
    storage.close();
  });
});
