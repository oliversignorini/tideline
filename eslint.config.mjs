import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

/** @type {import("eslint").Linter.Config[]} */
export default [
  { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "adapters/django/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
];
