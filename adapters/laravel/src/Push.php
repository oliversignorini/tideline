<?php

namespace Tideline\Laravel;

use Illuminate\Database\DetectsConcurrencyErrors;
use Illuminate\Database\DetectsLostConnections;
use Illuminate\Database\QueryException;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Support\Facades\DB;
use Throwable;

/**
 * The push pipeline: runs the host's commands, each in its own transaction with its receipt
 * (docs/protocol.md, "Push"), ported from tideline_django's services.
 */
final class Push
{
    use DetectsConcurrencyErrors, DetectsLostConnections;

    /**
     * Run a push's commands in order and answer one receipt each. A replayed id gets its first
     * receipt back; a caller who may not write gets `permission_denied` and nothing runs.
     *
     * @param  list<array{id: string, name: string, args: array, base_versions: list<array{kind: string, id: string, version: int}>}>  $commands
     */
    public function apply(mixed $user, string $scope, array $commands, bool $writable): array
    {
        return array_map(fn (array $command) => $this->one($user, $scope, $command, $writable), $commands);
    }

    private function one(mixed $user, string $scope, array $command, bool $writable): array
    {
        // The primary: a replica behind it would miss a receipt that just committed.
        $receipts = fn () => DB::table('tideline_command_receipts')->useWritePdo()->where('id', $command['id']);
        $existing = $receipts()->first();
        if ($existing === null) {
            if (! $writable) {
                // Not stored: nothing ran, so it may run once the caller can write.
                return ['id' => $command['id'], 'status' => 'rejected', 'code' => 'permission_denied'];
            }
            try {
                return DB::transaction(function () use ($user, $scope, $command, $receipts) {
                    // Claimed first: a concurrent replay of the same id waits on this key.
                    DB::table('tideline_command_receipts')->insert([
                        'id' => $command['id'], 'scope' => $scope, 'name' => $command['name'], 'status' => 'rejected',
                    ]);
                    $receipts()->update($this->run($user, $scope, $command));

                    return self::wire($receipts()->first());
                });
            } catch (UniqueConstraintViolationException $e) {
                // A concurrent replay of the same id committed first; with no receipt, the
                // violation was the host's, raised at commit: fail the push so it is resent.
                $existing = $receipts()->first() ?? throw $e;
            }
        }
        if ($existing->scope !== $scope) {
            // Never reveal another scope's receipt.
            return ['id' => $command['id'], 'status' => 'rejected', 'code' => 'command_id_in_use'];
        }

        return self::wire($existing);
    }

    /** What running `$command` did, as receipt columns. */
    private function run(mixed $user, string $scope, array $command): array
    {
        $handler = Tideline::handler($command['name']);
        if ($handler === null) {
            return ['code' => 'unknown_command'];
        }
        $current = null;
        try {
            // Its own savepoint: a refusal rolls back only this command's writes.
            $result = DB::transaction(function () use ($handler, $user, $scope, $command, &$current) {
                $current = $this->conflicts($scope, $command['base_versions']);
                if ($current !== null) {
                    throw new CommandError('version_conflict', 'Someone changed this first.', 'conflicted');
                }
                $result = $handler($user, $scope, $command['args']);

                // Fails here, not at the receipt's save, so it is internal_error.
                return $result ? json_encode($result, JSON_THROW_ON_ERROR) : null;
            });
        } catch (CommandError $e) {
            return [
                'status' => $e->status,
                'code' => $e->errorCode,
                'message' => $e->getMessage(),
                'result' => $e->errorCode === 'version_conflict' && $current !== null
                    ? json_encode(['current' => $current]) : null,
            ];
        } catch (Throwable $e) {
            if ($e instanceof QueryException && ($this->causedByConcurrencyError($e) || $this->causedByLostConnection($e))) {
                // A deadlock or a dropped connection says nothing about the command: fail the
                // push so the client resends it. The receipts before it committed.
                throw $e;
            }
            // A bug, not the command's fault. A 500 would leave the client resending it
            // forever and nothing behind it would sync.
            report($e);

            return ['code' => 'internal_error'];
        }
        $seq = DB::table('tideline_sync_counters')->where('scope', $scope)->value('last_seq');

        return ['status' => 'accepted', 'result' => $result, 'seq' => (int) $seq];
    }

    /**
     * The based-on rows' current versions when any moved, else null. Read under the scope's
     * counter lock: every write to the scope takes it in recordChange, so none lands between
     * this check and the commit.
     */
    private function conflicts(string $scope, array $baseVersions): ?array
    {
        if ($baseVersions === []) {
            return null;
        }
        DB::statement(Tideline::HOLD_SCOPE, [$scope]);
        $current = [];
        foreach (array_unique(array_column($baseVersions, 'kind')) as $kind) {
            $ids = array_column(array_filter($baseVersions, fn ($ref) => $ref['kind'] === $kind), 'id');
            foreach (Tideline::liveRows($kind, $scope, $ids) as $id => $row) {
                $current[$kind.'/'.$id] = (int) $row['version'];
            }
        }
        $moved = false;
        $refs = [];
        foreach ($baseVersions as $ref) {
            $version = $current[$ref['kind'].'/'.strtolower($ref['id'])] ?? null;
            $moved = $moved || $version !== $ref['version'];
            if ($version !== null) {
                $refs[] = ['kind' => $ref['kind'], 'id' => $ref['id'], 'version' => $version];
            }
        }

        return $moved ? $refs : null;
    }

    /** A Receipt on the wire: only the fields this one has. */
    private static function wire(object $receipt): array
    {
        $body = ['id' => $receipt->id, 'status' => $receipt->status];
        if ($receipt->seq !== null) {
            $body['seq'] = (int) $receipt->seq;
        }
        foreach (['code', 'message'] as $key) {
            if ((string) $receipt->{$key} !== '') {
                $body[$key] = $receipt->{$key};
            }
        }
        if ($receipt->result !== null) {
            // As objects, so `{}` stays `{}` on the way back out.
            $body['result'] = json_decode($receipt->result);
        }

        return $body;
    }
}
