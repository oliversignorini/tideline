<?php

namespace Tideline\Laravel\Tests;

use Illuminate\Database\Events\TransactionCommitting;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Support\Facades\DB;
use Illuminate\Testing\TestResponse;
use PDOException;
use PHPUnit\Framework\Attributes\DataProvider;
use RuntimeException;
use Tideline\Laravel\CommandError;
use Tideline\Laravel\Tideline;

/** `POST {base}/push`, ported from adapters/django/tests/test_push.py (docs/protocol.md, "Push"). */
final class PushTest extends TestCase
{
    private function send(mixed $body, ?string $user = 'ann'): TestResponse
    {
        $raw = is_string($body) ? $body : json_encode($body);

        return $this->call('POST', '/tideline/push', server: $this->transformHeadersToServerVars(
            ['Content-Type' => 'application/json', 'Accept' => 'application/json', ...self::bearer($user)],
        ), content: $raw);
    }

    private function push(array $commands, string $scope = 'a', string $user = 'ann'): array
    {
        $response = $this->send(['scope' => $scope, 'commands' => $commands], $user);
        $response->assertOk();
        $results = $response->json('results');
        $this->assertSame(array_column($commands, 'id'), array_column($results, 'id'));

        return $results;
    }

    private static function create(string $title = 'note', ?string $id = null): array
    {
        return ['id' => self::uuid(), 'name' => 'notes.create', 'args' => ['id' => $id ?? self::uuid(), 'title' => $title]];
    }

    private static function rename(string $id, string $title, ?int $base = null, string $kind = 'note'): array
    {
        $command = ['id' => self::uuid(), 'name' => 'notes.rename', 'args' => ['id' => $id, 'title' => $title]];
        if ($base !== null) {
            $command['base_versions'] = [['kind' => $kind, 'id' => $id, 'version' => $base]];
        }

        return $command;
    }

    private static function note(string $id): ?object
    {
        return DB::table('notes')->where('id', $id)->first();
    }

    public function test_an_accepted_command_answers_its_seq_and_result(): void
    {
        $create = self::create('first');

        [$receipt] = $this->push([$create]);

        $this->assertSame(['id' => $create['id'], 'status' => 'accepted', 'seq' => 1, 'result' => ['id' => $create['args']['id']]], $receipt);
        $this->assertSame('first', self::note($create['args']['id'])->title);
    }

    public function test_commands_run_in_order(): void
    {
        $create = self::create('v1');
        $note = $create['args']['id'];

        $receipts = $this->push([$create, self::rename($note, 'v2'), self::rename($note, 'v3')]);

        $this->assertSame([1, 2, 3], array_column($receipts, 'seq'));
        $this->assertArrayNotHasKey('result', $receipts[1]);
        $this->assertSame(['v3', 3], [self::note($note)->title, (int) self::note($note)->version]);
    }

    public function test_a_replay_gets_its_first_receipt_and_runs_nothing(): void
    {
        $create = self::create('once');
        [$first] = $this->push([$create]);

        $create['args']['title'] = 'twice';
        [$again] = $this->push([$create]);

        $this->assertSame($first, $again);
        $this->assertSame(['once'], DB::table('notes')->pluck('title')->all());
    }

    public function test_a_command_id_from_another_scope_is_in_use(): void
    {
        $create = self::create();
        $this->push([$create]);

        [$taken] = $this->push([$create], 'b', 'bob');

        $this->assertSame(['rejected', 'command_id_in_use'], [$taken['status'], $taken['code']]);
        $this->assertArrayNotHasKey('seq', $taken);
        $this->assertArrayNotHasKey('result', $taken);
    }

    public function test_an_unknown_command_is_rejected_and_the_rest_still_run(): void
    {
        $unknown = ['id' => self::uuid(), 'name' => 'notes.nope', 'args' => (object) []];

        [$r1, $r2, $r3] = $this->push([self::create('before'), $unknown, self::create('after')]);

        $this->assertSame(['rejected', 'unknown_command'], [$r2['status'], $r2['code']]);
        $this->assertSame(['accepted', 'accepted'], [$r1['status'], $r3['status']]);
    }

    public function test_a_stale_base_version_conflicts_and_writes_nothing(): void
    {
        $create = self::create('base');
        $note = $create['args']['id'];
        $this->push([$create, self::rename($note, 'mine', 1)]);

        [$lost] = $this->push([self::rename($note, 'theirs', 1)]);

        $this->assertSame(['conflicted', 'version_conflict'], [$lost['status'], $lost['code']]);
        $this->assertSame(['current' => [['kind' => 'note', 'id' => $note, 'version' => 2]]], $lost['result']);
        $this->assertSame('mine', self::note($note)->title);
    }

    public function test_a_base_version_on_a_missing_row_conflicts(): void
    {
        [$lost] = $this->push([self::rename(self::uuid(), 'ghost', 1)]);

        $this->assertSame(['conflicted', ['current' => []]], [$lost['status'], $lost['result']]);
    }

    public function test_without_base_versions_last_write_wins(): void
    {
        $create = self::create('base');
        $note = $create['args']['id'];
        $this->push([$create, self::rename($note, 'mine')]);

        [$last] = $this->push([self::rename($note, 'last')]);

        $this->assertSame('accepted', $last['status']);
        $this->assertSame(['last', 3], [self::note($note)->title, (int) self::note($note)->version]);
    }

    public function test_a_unique_violation_at_commit_fails_the_push_and_stores_nothing(): void
    {
        // A host's deferred unique constraint fires at COMMIT, after the receipt was written:
        // with no receipt left behind, the push fails so the client resends it.
        $fail = true;
        DB::connection()->getEventDispatcher()->listen(TransactionCommitting::class, function () use (&$fail) {
            if ($fail) {
                $fail = false;
                // A failed COMMIT ends the transaction, as Postgres does.
                DB::connection()->getPdo()->rollBack();
                throw new UniqueConstraintViolationException('testing', 'COMMIT', [], new PDOException('UNIQUE constraint failed'));
            }
        });
        $create = self::create('dup');

        $this->assertSame(500, $this->send(['scope' => 'a', 'commands' => [$create]])->status());
        $this->assertSame([0, 0], [DB::table('notes')->count(), DB::table('tideline_command_receipts')->count()]);

        [$receipt] = $this->push([$create]);
        $this->assertSame('accepted', $receipt['status']);
    }

    public function test_a_host_rejection_keeps_its_code_and_is_stored(): void
    {
        $rename = self::rename(self::uuid(), 'nothing there');

        [$receipt] = $this->push([$rename]);

        $this->assertSame(['rejected', 'not_found'], [$receipt['status'], $receipt['code']]);
        $this->assertSame([$receipt], $this->push([$rename]));
    }

    public function test_bad_args_are_invalid_args(): void
    {
        $bad = ['id' => self::uuid(), 'name' => 'notes.create', 'args' => ['id' => 'not-a-uuid', 'title' => 1]];

        [$receipt] = $this->push([$bad]);

        $this->assertSame(['rejected', 'invalid_args'], [$receipt['status'], $receipt['code']]);
    }

    private static function writeNote(string $scope, string $title): void
    {
        DB::table('notes')->insert(['id' => self::uuid(), 'scope' => $scope, 'title' => $title, 'version' => 1]);
    }

    public function test_a_rejected_command_rolls_back_its_writes(): void
    {
        Tideline::command('notes.half', function ($user, string $scope) {
            self::writeNote($scope, 'half');
            throw new CommandError('half_done', 'Wrote half.', 'conflicted');
        });

        [$receipt] = $this->push([['id' => self::uuid(), 'name' => 'notes.half', 'args' => (object) []]]);

        $this->assertSame(['conflicted', 'half_done'], [$receipt['status'], $receipt['code']]);
        $this->assertSame(0, DB::table('notes')->count());
    }

    public function test_a_crashing_handler_is_internal_error_and_the_batch_goes_on(): void
    {
        Tideline::command('notes.crash', function ($user, string $scope) {
            self::writeNote($scope, 'crashed');
            throw new RuntimeException('boom');
        });

        [$r1, $r2] = $this->push([['id' => self::uuid(), 'name' => 'notes.crash', 'args' => (object) []], self::create('after')]);

        $this->assertSame(['rejected', 'internal_error'], [$r1['status'], $r1['code']]);
        $this->assertSame('accepted', $r2['status']);
        $this->assertFalse(DB::table('notes')->where('title', 'crashed')->exists());
    }

    public function test_a_non_json_result_is_internal_error_and_rolls_back(): void
    {
        Tideline::command('notes.odd', function ($user, string $scope) {
            self::writeNote($scope, 'odd');

            return ['bytes' => "\xB1\x31"];
        });

        [$r1, $r2] = $this->push([['id' => self::uuid(), 'name' => 'notes.odd', 'args' => (object) []], self::create('after')]);

        $this->assertSame(['rejected', 'internal_error'], [$r1['status'], $r1['code']]);
        $this->assertSame('accepted', $r2['status']);
        $this->assertFalse(DB::table('notes')->where('title', 'odd')->exists());
    }

    // Access: the host's hooks decide (docs/protocol.md, "Write access").

    public function test_a_reader_who_cannot_write_is_denied_and_nothing_is_stored(): void
    {
        $batch = [self::create('read-only'), self::create('read-only too')];

        $denied = $this->push($batch, user: 'cat');

        $this->assertSame([['rejected', 'permission_denied']], array_values(array_unique(
            array_map(fn ($r) => [$r['status'], $r['code']], $denied), SORT_REGULAR)));
        $this->assertSame([0, 0], [DB::table('notes')->count(), DB::table('tideline_command_receipts')->count()]);
        $firsts = $this->push($batch);
        $this->assertSame($firsts, $this->push($batch, user: 'cat'));
    }

    public function test_no_user_is_401(): void
    {
        $this->assertSame([401, 'unauthenticated'], self::error($this->send(['scope' => 'a', 'commands' => [self::create()]], null)));
    }

    public function test_a_scope_the_user_cannot_read_is_403(): void
    {
        $this->assertSame([403, 'scope_forbidden'], self::error($this->send(['scope' => 'a', 'commands' => [self::create()]], 'bob')));
    }

    public static function malformedBodies(): array
    {
        $create = fn (array $over = []) => [...self::create(), ...$over];

        return [
            'not json' => ['not json'],
            'a list' => ['[]'],
            'no commands' => [['scope' => 'a']],
            'empty commands' => [['scope' => 'a', 'commands' => []]],
            'empty scope' => [['scope' => '', 'commands' => [$create()]]],
            'unknown key' => [['scope' => 'a', 'commands' => [$create()], 'surprise' => 1]],
            'no name' => [['scope' => 'a', 'commands' => [['id' => self::uuid(), 'args' => (object) []]]]],
            'name not lower case' => [['scope' => 'a', 'commands' => [$create(['name' => 'Notes.Create'])]]],
            'id not a uuid' => [['scope' => 'a', 'commands' => [$create(['id' => 'not-a-uuid'])]]],
            'args a list' => [['scope' => 'a', 'commands' => [$create(['args' => []])]]],
            'half a base version' => [['scope' => 'a', 'commands' => [$create(['base_versions' => [['kind' => 'note']]])]]],
        ];
    }

    #[DataProvider('malformedBodies')]
    public function test_a_malformed_body_is_400(mixed $body): void
    {
        $this->assertSame([400, 'invalid_request'], self::error($this->send($body)));
    }

    public function test_too_many_commands_is_413(): void
    {
        $body = ['scope' => 'a', 'commands' => array_map(fn () => self::create(), range(1, 201))];

        $this->assertSame([413, 'batch_too_large'], self::error($this->send($body)));
    }

    public function test_too_many_bytes_is_413(): void
    {
        $body = ['scope' => 'a', 'commands' => [self::create(str_repeat('x', 1024 * 1024))]];

        $this->assertSame([413, 'batch_too_large'], self::error($this->send($body)));
        $this->assertSame(0, DB::table('notes')->count());
    }
}
