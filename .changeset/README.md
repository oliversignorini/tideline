# Changesets

Every `@tideline/*` package, `tideline-django` and `tideline/laravel` (Packagist, from `@tideline/laravel`'s version) ship at one version (D18): same version, same protocol.

- A PR that changes a package adds a changeset: `pnpm changeset`, pick any package, write one line for the changelog. Docs-only and test-only changes need none.
- Until 1.0: a protocol-breaking change bumps the **minor**, anything else the **patch**.
- A release runs `pnpm changeset version`: it moves every package to the new version, writes it into `adapters/django/pyproject.toml` and `uv.lock`, and adds the entry to the root `CHANGELOG.md`. Never edit a version by hand; `pnpm lint` fails on a mismatch.
