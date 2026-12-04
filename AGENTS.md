# tideline

A hand-built sync engine for Ollie's apps. The browser keeps a copy of the data, reads it locally, applies writes at once and syncs them to the server in the background; other clients get the change live. It is a library, not an app: one wire protocol, one browser core, and a thin server adapter per stack (Django, Next + Drizzle first). Read `docs/architecture/decisions.md` and `docs/architecture/plan.md` before any work.

## Commands

- Install: `pnpm bootstrap` (`pnpm install` plus `uv sync` in `adapters/django`)
- Lint + typecheck: `pnpm check` (ESLint, Prettier, ruff, `tsc` in every package; Pint and Larastan for `adapters/laravel`, in Docker)
- Unit tests: `pnpm test` (Vitest, every package; PHPUnit for `adapters/laravel`, in Docker); `uv run pytest` in `adapters/django`
- Packaging: `pnpm pack:check` builds each package to `dist` (`tsc -p tsconfig.build.json`), packs it, installs the tarballs into a scratch app outside the workspace and imports and typechecks every entry point; then builds the Django wheel and migrates it in a fresh venv; then archives `adapters/laravel` at HEAD the way Packagist does (`git archive`, honouring its `.gitattributes` export-ignore), asserts it ships only `src/`, `database/`, `composer.json` and `LICENSE`, and runs `composer validate --strict`, `composer install` and a PSR-4 autoload of the main classes in the Dockerfile's `php` image (needs Docker, no host PHP). Inside the workspace `exports` point at `src`; `publishConfig` points the published manifest at `dist`. Relative imports carry `.ts` so the emitted `.js` resolves in Node.
- Conformance: `pnpm conformance <base-url>` (an adapter's demo app); `pnpm reference-server [port]` starts one to point it at. Contract: `docs/protocol.md`, "Conformance"
- Copy into an app: `pnpm vendor <dest> <protocol|client|react|vue|drizzle|supabase|django>...` (`docs/install/`); a vendored `react` or `vue` copy resolves the framework from the host app's `node_modules`, so put it inside the app
- Changeset: `pnpm changeset` (one line for the changelog). Every PR into `beta` that changes a package needs one; docs-only and test-only changes don't (`.github/workflows/changeset.yml`). Release: `pnpm changeset version` moves every package and `tideline-django` to one version and writes `CHANGELOG.md`; `pnpm lint` fails on a hand-edited mismatch. Until 1.0: protocol-breaking bumps the minor, else the patch (`.changeset/README.md`).
- CI runs the `checks:` block in `orca.yaml`.
- Release: a `v*` tag on `main` runs `.github/workflows/release.yml` (gate, publish, install back); dry run by `workflow_dispatch`. `docs/releasing.md`

## Layout

- `packages/protocol`: the wire protocol: spec, TypeScript types, the reference server and the conformance suite.
- `packages/client`: browser core: local store, outbox, sync loop, live stream, multi-tab.
- `packages/react`: React bindings.
- `packages/vue`: Vue bindings, the same four pieces as composables.
- `packages/cli`: `@tideline/cli`, bin `tideline`. `tideline init [--stack django|drizzle] [--dry-run]` writes the app-side glue (D18) from `templates/` (shipped as they are; typechecked by `tsc -p templates`, the Django ones linted by ruff): it creates files and appends marked blocks, never overwrites, and a second run is a no-op. `e2e/keel.test.ts` and `e2e/skiff.test.ts` run it on a scratch copy of each template (a clone, or `TIDELINE_KEEL_DIR`/`TIDELINE_SKIFF_DIR`), fill the hooks from `e2e/*-fixture/` and sync the demo resource; they need Postgres at `TIDELINE_TEST_POSTGRES_URL` (keel also Redis at `TIDELINE_TEST_REDIS_URL`) and are skipped, saying why, without them or without access to the template; CI runs them in `.github/workflows/init-e2e.yml` (service containers; the templates are public, cloned anonymously), where a skip fails (`TIDELINE_E2E_REQUIRED`).
- `adapters/django`, `adapters/drizzle`, `adapters/supabase`, `adapters/laravel`: server adapters. Each must pass the conformance suite.
- `adapters/drizzle/demo`: the Next project the Drizzle adapter is checked against. With `DATABASE_URL` set (`.env.example`): `pnpm --filter @tideline/drizzle-demo db:push`, then `... dev`; base URL `http://localhost:3000/api/tideline`, then `pnpm conformance <base-url>`. `src/conformance.test.ts` runs the full suite against it on PGlite. The stream is poked in-process by push and re-reads every scope each 15 s heartbeat, so writes from another process or outside push reach it within one.
- `adapters/supabase/demo`: the Next notes demo on a local Supabase (Postgres, PostgREST, Auth; `supabase/config.toml`, API on port 55321). In it: `supabase start`, then `pnpm --filter @tideline/supabase-demo seed` prints the env lines (keys and the three users' tokens) for `... dev` and `pnpm conformance http://localhost:3000/api/tideline`. `src/conformance.test.ts` runs the full suite against it and is skipped when that stack isn't running. Without a stack, `adapters/supabase/src/index.test.ts` runs the routes on PGlite standing in for PostgREST (CI), and `sql.test.ts` runs the SQL on PGlite plus its two-connection races on a real Postgres at `TIDELINE_TEST_POSTGRES_URL` (default `postgres://postgres@127.0.0.1:5432/postgres`; it makes and drops its own database; skipped when none answers). The adapter's migration is `adapters/supabase/src/tideline.sql`; the demo carries a byte-for-byte copy.
- `adapters/laravel`: a Composer package (`src/`, its migration in `database/`) and its notes demo app (`demo/`). PHP never runs on the host: the `Dockerfile` builds the demo on a fresh SQLite database, `docker run -p 4190:8000 tideline-laravel-demo`, base URL `http://127.0.0.1:4190/api/tideline`. `conformance.test.ts` (in `pnpm test`, so it needs Docker) builds it and runs the full suite. `pnpm --filter @tideline/laravel php <lint|analyse|test>` runs Pint, Larastan or PHPUnit (`tests/`, testbench on SQLite) in the Dockerfile's `check` stage. Packagist ships `src/` and `database/` only (`.gitattributes`). The host's hooks are Laravel Gates (`tideline.read`, `tideline.write`) and `Tideline::rows` / `Tideline::command` in a service provider; the caller is `$request->user()`. The stream reads the change log once a second and holds a PHP worker and a DB connection while open.
- `adapters/django/demo`: the Django notes demo project. In `adapters/django`: `uv run python manage.py migrate`, then `uv run uvicorn demo.asgi:application --port 4180` (the stream needs ASGI; `TIDELINE_REDIS_URL` switches it to Redis) and `pnpm conformance http://127.0.0.1:4180/tideline`. `tests/test_conformance.py` runs the same suite under uvicorn, in-process and on Redis (`TIDELINE_TEST_REDIS_URL`, skipped when none answers). Behind keel's Next proxy: `docs/recipes/keel-next-proxy.md`.
- `docs/install/`: add tideline to a keel app or a skiff app, one screen first. Each guide is replayed by script on a fresh clone of its template; change it when the code it shows changes. `expo.md` covers the phone side (the SQLite driver passed to `openClient`) and has no template to replay on.
- `demo/`: one small app run against every adapter, as a React page (`/`) and its Vue twin (`/vue.html`). `src/demo.test.ts` (in `pnpm test`, so CI) runs its browser test, two windows and offline edits, against the reference server, the Django demo and the Next demo (`src/backends.ts`). `pnpm reference-server`, then `TIDELINE_URL=<base-url> pnpm --filter @tideline/demo dev` (default `http://127.0.0.1:4100`); `?device=2` makes a second window of one browser its own device; `?user=bob&scope=b` switches the demo user; `?url=`, `?schema=` and `?auth=` point it at any adapter (`demo/src/config.ts`).

## Rules

- Branch first, from `beta`; PR into `beta`. `beta` is released onto `main` as a tagged release (version tag + changelog). Conventional commits.
- Test first for logic. Run lint, typecheck and the touched tests before you say it is done.
- A new package builds to `dist`, joins the shared version (add it to the fixed group in `.changeset/config.json`; `pnpm lint` fails until it is), and is covered by the release gate (D18).
- The protocol is the contract. A behaviour change lands in `docs/protocol.md` and the conformance suite first, then in the client and every adapter.
- An adapter never decides who may see or change a row. It calls the host app's own scope and permission hooks.
- Harvest before writing: the decisions file lists the code in Ollie's other repos to port. Copy it in with its tests; do not import across repos.
- Domain terms: `GLOSSARY.md`. Decisions: D-numbered entries in `docs/architecture/decisions.md` (D1 onwards), not `docs/adr/`; a new one takes the next number. See `docs/agents/`.
- Never read or commit secrets; only `.env.example` is tracked.

## Agent skills

- Issue tracker: `docs/agents/issue-tracker.md`
- Triage labels: `docs/agents/triage-labels.md`
- Domain docs: `docs/agents/domain.md`
