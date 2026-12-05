# Upgrading tideline

Every tideline package (`@tideline/*` on npm, `tideline-django` on PyPI) ships at one version, and they move together: never mix two versions in one app. The glue `tideline init` wrote (the routes, the hooks file, the browser file) is yours and an upgrade never touches it.

## 1. Bump the version

If the app has the `tideline` Dependabot group from its install guide ([keel](keel.md), [skiff](skiff.md)), merge its PR: it moves every tideline package at once. By hand:

```sh
pnpm up --latest "@tideline/*"                  # skiff; keel: pnpm --dir apps/web up --latest "@tideline/*"
uv lock --directory apps/api --upgrade-package tideline-django   # keel, then uv sync
```

Then `migrate` (Django) or `db:generate && db:migrate` (Drizzle) in case the release adds to tideline's tables, and run the app's tests.

## 2. Read the changelog

[CHANGELOG.md](../../CHANGELOG.md) has one entry per version, the same for every package. Until 1.0, a minor bump (0.1 to 0.2) may change the protocol; a patch never does.

## 3. A protocol change and the copies already in the field

The protocol has its own version, sent by the client on every request ([protocol.md](../protocol.md), "Versions"). A server answers a client speaking a version it doesn't with `426 protocol_mismatch`, and that client stops syncing: its writes wait in its outbox, nothing is lost, and `useSyncStatus()` carries `protocolMismatch` so the app can tell the person to update.

So when the changelog says the protocol version changed:

- **Browsers** pick up the new client on their next page load. A tab left open keeps the old client until it reloads, so show a "reload to update" message on `protocolMismatch`.
- **Phones** (Expo) keep the old client until the person installs the new build. Ship the app update, and let it reach people, before the server stops speaking the old version; until then an old phone queues its writes and syncs none.
- Deploy the server and the web app together, so a fresh page never meets a server that refuses it.

A release that changes only the packages, not the protocol, needs none of this.

## 4. See what changed in the glue

`init` never overwrites a file, so a newer release's glue doesn't reach an app by itself. To see what it would write now:

```sh
pnpm dlx @tideline/cli@<version> init --dry-run
```

It lists each file it would create or the block it would append, and the ones already there. To compare a file you already have, run `init` in a scratch clone of your template (or move your copy aside) and diff the two; take what you want by hand.
