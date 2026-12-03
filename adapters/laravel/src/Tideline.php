<?php

namespace Tideline\Laravel;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;
use LogicException;
use Tideline\Laravel\Http\SyncController;

/**
 * The host's side of the adapter. In a service provider's `boot()`:
 *
 * - `Tideline::rows($kind, fn (string $scope, array $ids): iterable)`: the live rows of one
 *   kind among `$ids`, each `['id' => …, 'version' => …, 'data' => […]]`. An id it leaves out
 *   was deleted. Ids compare case-insensitively: `$ids` holds each id in lower and upper case,
 *   so `whereIn('id', $ids)` finds a row however the host stores it, and the id it returns
 *   may be in either case (stored ids mixing cases within one id are not found).
 * - `Tideline::command($name, fn ($user, string $scope, array $args): ?array)`: the command
 *   registry. `$args` is the JSON object as an array; objects nested in it stay `stdClass`.
 *   A handler writes through the host's services (each calling `recordChange`) and throws
 *   `CommandError` to refuse.
 * - Gates `tideline.read` and `tideline.write`, `fn ($user, string $scope): bool`: who may
 *   read a scope, and who may change it (asked once per push). Undefined, they deny.
 *
 * The caller is `$request->user()`: mount the routes inside the host's own auth middleware,
 * `Route::middleware('auth:sanctum')->prefix('tideline')->group(fn () => Tideline::routes())`.
 */
final class Tideline
{
    /** @var array<string, callable> */
    private static array $rows = [];

    /** @var array<string, callable> */
    private static array $commands = [];

    // One statement takes the next number and locks the scope's counter row until the caller
    // commits. Postgres and SQLite (3.35+) both run it; MySQL doesn't.
    private const NEXT_SEQ = 'INSERT INTO tideline_sync_counters (scope, last_seq, epoch_bumps) VALUES (?, 1, 0) '
        .'ON CONFLICT (scope) DO UPDATE SET last_seq = tideline_sync_counters.last_seq + 1 RETURNING last_seq';

    // Takes the scope's counter lock without numbering anything.
    public const HOLD_SCOPE = 'INSERT INTO tideline_sync_counters (scope, last_seq, epoch_bumps) VALUES (?, 0, 0) '
        .'ON CONFLICT (scope) DO UPDATE SET last_seq = tideline_sync_counters.last_seq';

    private const BUMP_EPOCH = 'INSERT INTO tideline_sync_counters (scope, last_seq, epoch_bumps) VALUES (?, 0, 1) '
        .'ON CONFLICT (scope) DO UPDATE SET epoch_bumps = tideline_sync_counters.epoch_bumps + 1';

    public static function rows(string $kind, callable $rows): void
    {
        self::$rows[$kind] = $rows;
    }

    public static function command(string $name, callable $handler): void
    {
        self::$commands[$name] = $handler;
    }

    /** The three routes, under the prefix and middleware the host wraps them in. */
    public static function routes(): void
    {
        Route::get('pull', [SyncController::class, 'pull']);
        Route::post('push', [SyncController::class, 'push']);
        Route::get('stream', [SyncController::class, 'stream']);
    }

    /**
     * Number one change to `$kind`/`$id`, now at `$version` (a delete too: the row is gone, so
     * its tombstone takes the version from here), and return its `seq`. Call it last in the
     * writing service's `DB::transaction()`: it holds the scope's counter lock until that commits.
     */
    public static function recordChange(string $scope, string $kind, string $id, int $version): int
    {
        // shortcut: the default connection only; take a connection name when a host syncs from another.
        if (DB::transactionLevel() === 0) {
            throw new LogicException("recordChange must run inside the writing service's transaction");
        }
        $seq = (int) DB::selectOne(self::NEXT_SEQ, [$scope], false)->last_seq;
        DB::table('tideline_changes')->insert([
            'scope' => $scope, 'seq' => $seq, 'kind' => $kind, 'object_id' => strtolower($id), 'version' => $version,
        ]);

        return $seq;
    }

    /**
     * Start every client of `$scope` over (D9). Call it when who may see what in the scope
     * changes, and after restoring the scope's data from a backup: a restore brings back the
     * same change log, so the epoch cannot move by itself.
     */
    public static function bumpEpoch(string $scope): void
    {
        DB::statement(self::BUMP_EPOCH, [$scope]);
    }

    /**
     * @internal The live rows of `$kind` among `$ids`, keyed by lower-case id: the change log
     * and the wire use lower case, the host may store either.
     *
     * @param  list<string>  $ids
     * @return array<string, array{id: string, version: int, data: mixed}>
     */
    public static function liveRows(string $kind, string $scope, array $ids): array
    {
        if (! isset(self::$rows[$kind]) || $ids === []) {
            return [];
        }
        $ids = array_map('strtolower', $ids);
        $live = [];
        foreach ((self::$rows[$kind])($scope, array_values(array_unique([...$ids, ...array_map('strtoupper', $ids)]))) as $row) {
            $live[strtolower((string) $row['id'])] = $row;
        }

        return $live;
    }

    /** @internal */
    public static function handler(string $name): ?callable
    {
        return self::$commands[$name] ?? null;
    }
}
