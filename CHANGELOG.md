# Changelog

Every `@tideline/*` package and `tideline-django` ship at one version (D18). Until 1.0: a protocol-breaking change bumps the minor, anything else the patch. Entries are written by `pnpm changeset version` (`.changeset/README.md`).

## 0.1.0

### @tideline/cli

#### Patch Changes

- `tideline init` scaffolds the Django or Drizzle glue into an app.

### @tideline/client

#### Patch Changes

- e72430e: `openClient` takes a `storage` driver (IndexedDB stays the default), so an Expo app runs on `openSqliteStorage`; that driver leads alone without Web Locks or BroadcastChannel, a browser page without Web Locks (not a secure context) refuses to open rather than run two syncing tabs, and both drivers refuse a put of `undefined`.
- Updated dependencies [58b5ddc]
- Updated dependencies [9cd6090]
  - @tideline/protocol@0.1.0

### @tideline/protocol

#### Minor Changes

- 58b5ddc: First published release.

#### Patch Changes

- 9cd6090: Protocol version check on connect: the client sends `tideline-protocol`, a server that doesn't speak it answers `426 protocol_mismatch`, and the sync status shows `protocolMismatch`.

### @tideline/react

#### Patch Changes

- Updated dependencies [e72430e]
- Updated dependencies [58b5ddc]
- Updated dependencies [9cd6090]
  - @tideline/client@0.1.0
  - @tideline/protocol@0.1.0

### @tideline/vue

#### Patch Changes

- Updated dependencies [e72430e]
- Updated dependencies [58b5ddc]
- Updated dependencies [9cd6090]
  - @tideline/client@0.1.0
  - @tideline/protocol@0.1.0

### @tideline/drizzle

#### Patch Changes

- Updated dependencies [58b5ddc]
- Updated dependencies [9cd6090]
  - @tideline/protocol@0.1.0

### @tideline/laravel

#### Patch Changes

- 5615242: `tideline/laravel` ships on Packagist at the shared version, and `php artisan tideline:check-ids <table>…` fails when a synced table stores an id that is not a lower-case UUID.

### @tideline/supabase

#### Patch Changes

- Updated dependencies [58b5ddc]
- Updated dependencies [9cd6090]
  - @tideline/protocol@0.1.0
