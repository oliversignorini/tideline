import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // The fixtures are tests for the scratch apps, run there (e2e/skiff.test.ts), not here.
  test: { exclude: [...configDefaults.exclude, "e2e/*-fixture/**"] },
});
