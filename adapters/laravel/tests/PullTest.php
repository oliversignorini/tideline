<?php

namespace Tideline\Laravel\Tests;

use App\Notes;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use InvalidArgumentException;
use LogicException;
use PHPUnit\Framework\Attributes\DataProvider;
use Tideline\Laravel\Pull;
use Tideline\Laravel\Tideline;

/** `GET {base}/pull`, ported from adapters/django/tests/test_pull.py (docs/protocol.md, "Pull"). */
final class PullTest extends TestCase
{
    private function pull(string $scope = 'a', ?string $user = 'ann', array $query = []): TestResponse
    {
        return $this->getJson('/tideline/pull?'.http_build_query(['scope' => $scope, ...$query]), self::bearer($user));
    }

    private function ok(string $scope = 'a', array $query = []): array
    {
        $response = $this->pull($scope, query: $query);
        $response->assertOk();

        return $response->json();
    }

    private static function ids(array $refs): array
    {
        $ids = array_column($refs, 'id');
        sort($ids);

        return $ids;
    }

    private static function sorted(string ...$ids): array
    {
        sort($ids);

        return $ids;
    }

    private static function note(string $title, string $scope = 'a'): string
    {
        $id = self::uuid();
        Notes::create(null, $scope, ['id' => $id, 'title' => $title]);

        return $id;
    }

    private static function rename(string $id, string $title): void
    {
        Notes::rename(null, 'a', ['id' => $id, 'title' => $title]);
    }

    public function test_a_bootstrap_returns_every_row_at_its_current_state(): void
    {
        [$one, $two] = [self::note('one'), self::note('two')];

        $body = $this->ok();

        $this->assertSame('a', $body['scope']);
        $this->assertEqualsCanonicalizing(
            [['note', $one, 1, 'one'], ['note', $two, 1, 'two']],
            array_map(fn ($r) => [$r['kind'], $r['id'], $r['version'], $r['data']['title']], $body['rows']),
        );
        $this->assertSame([2, false, false, []], [$body['seq'], $body['has_more'], $body['reset'], $body['deleted']]);
        $this->assertNotEmpty($body['epoch']);
    }

    public function test_a_pull_since_returns_only_what_changed(): void
    {
        self::note('old');
        $first = $this->ok();
        $new = self::note('new');

        $body = $this->ok(query: ['since' => $first['seq'], 'epoch' => $first['epoch']]);

        $this->assertSame([$new], self::ids($body['rows']));
        $this->assertSame($first['seq'] + 1, $body['seq']);
    }

    public function test_nothing_changed_keeps_since_as_seq(): void
    {
        self::note('one');
        $first = $this->ok();

        $body = $this->ok(query: ['since' => $first['seq'], 'epoch' => $first['epoch']]);

        $this->assertSame([[], [], $first['seq']], [$body['rows'], $body['deleted'], $body['seq']]);
    }

    public function test_a_row_changed_several_times_appears_once_at_its_current_version(): void
    {
        $note = self::note('v1');
        self::rename($note, 'v2');
        self::rename($note, 'v3');

        $rows = $this->ok()['rows'];

        $this->assertCount(1, $rows);
        $this->assertSame([$note, 3, ['title' => 'v3']], [$rows[0]['id'], $rows[0]['version'], $rows[0]['data']]);
    }

    public function test_a_delete_is_a_tombstone_at_its_version(): void
    {
        $note = self::note('doomed');
        $first = $this->ok();
        Notes::delete(null, 'a', ['id' => $note]);

        foreach ([[], ['since' => $first['seq'], 'epoch' => $first['epoch']]] as $query) {
            $body = $this->ok(query: $query);
            $this->assertSame([], $body['rows']);
            $this->assertSame([['kind' => 'note', 'id' => $note, 'version' => 2]], $body['deleted']);
        }
    }

    public function test_a_tombstone_names_the_delete_even_on_an_earlier_page(): void
    {
        // The page stops at the rename, but the row is already gone: its tombstone carries
        // the delete's version, as the row's current state would.
        $note = self::note('v1');
        self::rename($note, 'v2');
        Notes::delete(null, 'a', ['id' => $note]);

        $body = $this->ok(query: ['limit' => 2]);

        $this->assertSame([['kind' => 'note', 'id' => $note, 'version' => 3]], $body['deleted']);
    }

    public function test_pages_follow_seq_without_losing_a_change(): void
    {
        $made = array_map(fn ($i) => self::note("n$i"), range(0, 4));

        $first = $this->ok(query: ['limit' => 2]);
        $second = $this->ok(query: ['since' => $first['seq'], 'epoch' => $first['epoch'], 'limit' => 2]);
        $third = $this->ok(query: ['since' => $second['seq'], 'epoch' => $second['epoch'], 'limit' => 2]);

        $this->assertSame([true, true, false], [$first['has_more'], $second['has_more'], $third['has_more']]);
        $this->assertSame(self::sorted(...$made), self::ids([...$first['rows'], ...$second['rows'], ...$third['rows']]));
    }

    public function test_a_limit_over_the_cap_is_read_as_the_cap(): void
    {
        foreach (range(0, Pull::MAX_LIMIT) as $i) {
            DB::transaction(fn () => Tideline::recordChange('a', 'note', self::uuid(), 2));
        }

        $body = $this->ok(query: ['limit' => Pull::MAX_LIMIT + 10]);

        $this->assertSame([Pull::MAX_LIMIT, true], [count($body['deleted']), $body['has_more']]);
    }

    public function test_since_past_the_last_seq_resets_from_zero(): void
    {
        $note = self::note('kept');
        $first = $this->ok();

        $body = $this->ok(query: ['since' => $first['seq'] + 500, 'epoch' => $first['epoch']]);

        $this->assertTrue($body['reset']);
        $this->assertSame([[$note], $first['seq']], [self::ids($body['rows']), $body['seq']]);
        $this->assertFalse($this->ok(query: ['since' => $first['seq'], 'epoch' => $first['epoch']])['reset']);
    }

    public static function staleEpochs(): array
    {
        return ['stale' => ['stale'], 'missing' => [null]];
    }

    #[DataProvider('staleEpochs')]
    public function test_a_stale_or_missing_epoch_resets(?string $epoch): void
    {
        $note = self::note('one');
        $first = $this->ok();

        $body = $this->ok(query: array_filter(['since' => $first['seq'], 'epoch' => $epoch]));

        $this->assertTrue($body['reset']);
        $this->assertSame([[$note], $first['epoch']], [self::ids($body['rows']), $body['epoch']]);
    }

    public function test_a_bootstrap_never_resets(): void
    {
        self::note('one');

        $this->assertFalse($this->ok(query: ['epoch' => 'stale'])['reset']);
    }

    public function test_a_reseed_that_writes_more_changes_moves_the_epoch(): void
    {
        // The data is replaced and the new log runs past the client's seq: only the epoch can
        // tell its copy is stale.
        $stale = self::note('stale');
        $first = $this->ok();
        DB::table('tideline_changes')->where('scope', 'a')->delete();
        DB::table('notes')->where('scope', 'a')->delete();
        $fresh = array_map(fn ($i) => self::note("n$i"), range(0, 2));

        $body = $this->ok(query: ['since' => $first['seq'], 'epoch' => $first['epoch']]);

        $this->assertTrue($body['reset']);
        $this->assertNotSame($first['epoch'], $body['epoch']);
        $this->assertSame(self::sorted(...$fresh), self::ids($body['rows']));
        $this->assertNotContains($stale, self::ids($body['rows']));
    }

    public function test_a_bumped_epoch_resets_a_client_at_the_last_seq(): void
    {
        // D9: who may see what changed, so every client of the scope starts over.
        $note = self::note('one');
        $first = $this->ok();
        Tideline::bumpEpoch('a');

        $body = $this->ok(query: ['since' => $first['seq'], 'epoch' => $first['epoch']]);

        $this->assertTrue($body['reset']);
        $this->assertNotSame($first['epoch'], $body['epoch']);
        $this->assertSame([[$note], $first['seq']], [self::ids($body['rows']), $body['seq']]);
        $this->assertFalse($this->ok(query: ['since' => $body['seq'], 'epoch' => $body['epoch']])['reset']);
    }

    public function test_an_empty_scope_still_has_an_epoch(): void
    {
        $body = $this->ok();

        $this->assertSame([0, [], false], [$body['seq'], $body['rows'], $body['has_more']]);
        $this->assertNotEmpty($body['epoch']);
    }

    public function test_each_scope_has_its_own_sequence(): void
    {
        self::note('theirs', 'b');
        self::note('theirs too', 'b');
        $mine = self::note('mine');

        $body = $this->ok();

        $this->assertSame([[$mine], 1], [self::ids($body['rows']), $body['seq']]);
    }

    public function test_record_change_outside_a_transaction_is_refused(): void
    {
        // The counter row's lock orders commits; taken outside a transaction it would be
        // released before the row it numbers is written.
        $this->expectException(LogicException::class);

        Tideline::recordChange('a', 'note', self::uuid(), 1);
    }

    public function test_record_change_numbers_changes_in_order(): void
    {
        $seqs = DB::transaction(fn () => array_map(fn () => Tideline::recordChange('z', 'note', self::uuid(), 1), range(1, 3)));

        $this->assertSame([1, 2, 3], $seqs);
    }

    public static function notLowerCaseIds(): array
    {
        $id = (string) Str::uuid7();

        return [
            'upper case' => [strtoupper($id)],
            'mixed case' => [substr($id, 0, 9).strtoupper(substr($id, 9))],
            'not a uuid' => ['note-1'],
        ];
    }

    #[DataProvider('notLowerCaseIds')]
    public function test_record_change_refuses_an_id_not_a_lower_case_uuid_and_writes_nothing(string $id): void
    {
        DB::beginTransaction();
        try {
            Tideline::recordChange('a', 'note', $id, 1);
            $this->fail("recordChange took $id");
        } catch (InvalidArgumentException $e) {
            $this->assertStringContainsString($id, $e->getMessage());
        }
        // Committed, so a write it made would stay.
        DB::commit();

        $this->assertSame([0, 0], [DB::table('tideline_changes')->count(), DB::table('tideline_sync_counters')->count()]);
    }

    public function test_pull_never_tombstones_a_row_that_exists(): void
    {
        // A host storing ids upper case: its write fails at recordChange, so its row is never
        // logged under an id its rows hook can't find.
        Schema::create('shouts', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->unsignedInteger('version');
        });
        Tideline::rows('shout', fn (string $scope, array $ids) => DB::table('shouts')->whereIn('id', $ids)->get()
            ->map(fn ($row) => ['id' => $row->id, 'version' => $row->version, 'data' => []]));
        $id = strtoupper(self::uuid());
        DB::table('shouts')->insert(['id' => $id, 'version' => 1]);
        try {
            DB::transaction(fn () => Tideline::recordChange('a', 'shout', $id, 1));
            $this->fail("recordChange took $id");
        } catch (InvalidArgumentException) {
        }
        $note = self::note('kept');

        $body = $this->ok();

        $this->assertSame([], $body['deleted']);
        $this->assertSame([$note], self::ids($body['rows']));
    }

    // Access: the host's hooks decide (docs/protocol.md, "Errors").

    public function test_no_user_is_401(): void
    {
        $this->assertSame([401, 'unauthenticated'], self::error($this->pull(user: null)));
        $this->assertSame([401, 'unauthenticated'], self::error($this->pull(user: 'nobody')));
    }

    public function test_a_scope_the_user_cannot_read_is_403(): void
    {
        $this->assertSame([403, 'scope_forbidden'], self::error($this->pull('b')));
        $this->assertSame([403, 'scope_forbidden'], self::error($this->pull('a', 'bob')));
    }

    public function test_a_reader_reads_both_scopes(): void
    {
        [$mine, $theirs] = [self::note("ann's"), self::note("bob's", 'b')];

        foreach (['a' => $mine, 'b' => $theirs] as $scope => $note) {
            $this->assertSame([$note], self::ids($this->pull($scope, 'cat')->json('rows')));
        }
    }

    public static function malformedQueries(): array
    {
        return [
            'since not a number' => [['since' => 'x']],
            'negative since' => [['since' => -1]],
            'since past bigint' => [['since' => '9223372036854775808']],
            'zero limit' => [['limit' => 0]],
            'limit not a number' => [['limit' => 'many']],
            'empty epoch' => [['epoch' => '']],
            'unknown key' => [['surprise' => '1']],
        ];
    }

    #[DataProvider('malformedQueries')]
    public function test_a_malformed_query_is_400(array $query): void
    {
        $this->assertSame([400, 'invalid_request'], self::error($this->pull(query: $query)));
    }

    public function test_a_missing_or_empty_scope_is_400(): void
    {
        foreach (['', 'scope='] as $query) {
            $response = $this->getJson("/tideline/pull?$query", self::bearer('ann'));
            $this->assertSame([400, 'invalid_request'], self::error($response));
        }
    }
}
