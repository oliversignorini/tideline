<?php

namespace Tideline\Laravel;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;
use InvalidArgumentException;
use LogicException;
use Tideline\Laravel\Http\ProtocolVersion;
use Tideline\Laravel\Http\SyncController;

/**
 * The host's side of the adapter. In a service provider's `boot()`:
 *
 * - `Tideline::rows($kind, fn (string $scope, array $ids): iterable)`: the live rows of one
 *   kind among `$ids`, each `['id' => …, 'version' => …, 'data' => […]]`. An id it leaves out
 *   was deleted, so it must return every id it is asked for that exists. `$ids` are lower-case
 *   UUIDs, as on the wire and in the change log, so the id rule: **store** synced ids as
 *   lower-case UUIDs, and return each row's id exactly so. The adapter can't see how the host
 *   stores ids: a host storing upper-case ids and lowercasing them before `recordChange` has
 *   its lookup miss and its live rows pulled as tombstones. `php artisan tideline:check-ids
 *   <table>…` fails on a stored id that breaks the rule; run it in the deploy.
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
    /** The wire protocol's version (docs/protocol.md, "Versions"), apart from the package version. */
    public const PROTOCOL_VERSION = 1;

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

    // protocol.schema.json's Uuid.
    public const UUID = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/';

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
        Route::middleware(ProtocolVersion::class)->group(function (): void {
            Route::get('pull', [SyncController::class, 'pull']);
            Route::post('push', [SyncController::class, 'push']);
            Route::get('stream', [SyncController::class, 'stream']);
        });
    }

    /**
     * Number one change to `$kind`/`$id`, now at `$version` (a delete too: the row is gone, so
     * its tombstone takes the version from here), and return its `seq`. Call it last in the
     * writing service's `DB::transaction()`: it holds the scope's counter lock until that commits.
     * `$id` must be a lower-case UUID, the form the wire carries: anything else throws
     * `InvalidArgumentException` and logs nothing. Pass the id as stored, never lowercased here:
     * the rows hook looks it up as given, so a stored upper-case id would pull as a tombstone
     * (the id rule, in the class docblock; `tideline:check-ids` checks the stored ids).
     */
    public static function recordChange(string $scope, string $kind, string $id, int $version): int
    {
        // shortcut: the default connection only; take a connection name when a host syncs from another.
        if (DB::transactionLevel() === 0) {
            throw new LogicException("recordChange must run inside the writing service's transaction");
        }
        if (preg_match(self::UUID, $id) !== 1) {
            throw new InvalidArgumentException("recordChange needs a lower-case UUID, as the wire carries; got '$id'");
        }
        $seq = (int) DB::selectOne(self::NEXT_SEQ, [$scope], false)->last_seq;
        DB::table('tideline_changes')->insert([
            'scope' => $scope, 'seq' => $seq, 'kind' => $kind, 'object_id' => $id, 'version' => $version,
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
     * @internal The live rows of `$kind` among `$ids`, keyed by id.
     *
     * @param  list<string>  $ids
     * @return array<string, array{id: string, version: int, data: mixed}>
     */
    public static function liveRows(string $kind, string $scope, array $ids): array
    {
        if (! isset(self::$rows[$kind]) || $ids === []) {
            return [];
        }
        $live = [];
        foreach ((self::$rows[$kind])($scope, $ids) as $row) {
            $live[(string) $row['id']] = $row;
        }

        return $live;
    }

    /** @internal */
    public static function handler(string $name): ?callable
    {
        return self::$commands[$name] ?? null;
    }
}
