<?php

namespace Tideline\Laravel\Tests;

use App\Notes;
use Tideline\Laravel\Http\SyncController;
use Tideline\Laravel\Pull;

/**
 * `GET {base}/stream` outside the conformance run: access before the stream opens, and the
 * stream's own loop (`events`) driven poll by poll. Ported from adapters/django/tests/test_stream.py;
 * no broker here, so its broker cases have no counterpart.
 */
final class StreamTest extends TestCase
{
    private function open(string $query, ?string $user = 'ann'): array
    {
        $response = $this->get("/tideline/stream?$query", ['Accept' => 'application/json', ...self::bearer($user)]);

        return [$response->status(), $response->json('error.code')];
    }

    /**
     * The frames `events` sends for `$scopes` when each step runs between two polls; the
     * stream ends after the last step.
     *
     * @param  list<callable(): void>  $steps
     */
    private static function frames(array $scopes, array $steps): array
    {
        $frames = [];
        SyncController::events($scopes, function (string $frame) use (&$frames) {
            $frames[] = $frame;
        }, function () use (&$steps) {
            $step = array_shift($steps);
            $step && $step();

            return $step !== null;
        });

        return $frames;
    }

    private static function seq(string $scope): string
    {
        [$seq, $epoch] = Pull::position($scope);

        return "event: seq\ndata: ".json_encode(['scope' => $scope, 'seq' => $seq, 'epoch' => $epoch])."\n\n";
    }

    private static function note(string $scope = 'a'): void
    {
        Notes::create(null, $scope, ['id' => self::uuid(), 'title' => 'x']);
    }

    public function test_it_opens_with_one_seq_per_scope(): void
    {
        self::note('b');

        $this->assertSame([": connected\n\n", self::seq('a'), self::seq('b')], self::frames(['a', 'b'], []));
    }

    public function test_a_poll_that_moved_nothing_sends_nothing(): void
    {
        $this->assertCount(3, self::frames(['a', 'b'], [fn () => null, fn () => null]));
    }

    public function test_a_write_sends_only_its_scopes_new_seq(): void
    {
        $frames = self::frames(['a', 'b'], [fn () => self::note('b')]);

        $this->assertSame(self::seq('b'), end($frames));
        $this->assertCount(4, $frames);
    }

    public function test_a_quiet_spell_pings(): void
    {
        $frames = self::frames(['a'], array_fill(0, 5, fn () => null));

        $this->assertSame([": connected\n\n", self::seq('a'), ": ping\n\n"], $frames);
    }

    // Access is checked before the stream opens (docs/protocol.md, "Errors").

    public function test_no_user_is_401(): void
    {
        $this->assertSame([401, 'unauthenticated'], $this->open('scope=a', null));
    }

    public function test_a_scope_the_user_cannot_read_is_403(): void
    {
        $this->assertSame([403, 'scope_forbidden'], $this->open('scope=a&scope=b'));
    }

    public function test_a_malformed_query_is_400(): void
    {
        foreach (['', 'scope=', 'scope=a&since=1'] as $query) {
            $this->assertSame([400, 'invalid_request'], $this->open($query));
        }
    }
}
