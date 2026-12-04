# Add tideline to a Laravel app

The server side for a Laravel host (ballast's API). The browser side is the same as in [keel.md](keel.md): point the client at the routes below.

Unlike the keel and skiff guides, this one is not replayed on a fresh app. What is checked: the adapter's PHPUnit suite and the conformance suite run against the notes demo in `adapters/laravel/demo`, whose `AppServiceProvider` is the full example of the hooks.

## 1. Install

```sh
composer require tideline/laravel
php artisan migrate
```

The service provider is auto-discovered: `migrate` adds the change log tables.

## 2. Hooks and routes

In a service provider's `boot()`: Gates `tideline.read` and `tideline.write`, a row reader per kind with `Tideline::rows`, and the commands with `Tideline::command`. Mount the routes inside your own auth middleware:

```php
Route::middleware('auth:sanctum')->prefix('tideline')->group(fn () => Tideline::routes());
```

Each command writes through your own services, each calling `Tideline::recordChange($scope, $kind, $id, $version)` last inside its `DB::transaction()`.

## 3. The id rule

Synced ids must be **stored** as lower-case UUIDs (`Str::uuid7()` gives one; Postgres's `uuid` type always reads back lower-case). The client asks `Tideline::rows` for ids exactly as the change log holds them, and the rows hook must return every id it is asked for that exists: an id it leaves out goes to every client as a delete. `recordChange` refuses an id that isn't a lower-case UUID, but it can't see how you store it, so a table holding upper-case ids that you lowercase before calling `recordChange` has its live rows pulled as tombstones.

Check it in the deploy, after `migrate`, naming each synced table (`table`, or `table:column` when the id isn't `id`):

```sh
php artisan tideline:check-ids notes projects:uuid
```

It reads the first 1000 rows of each (`--sample=` to change) and exits non-zero on any id that isn't a lower-case UUID.
