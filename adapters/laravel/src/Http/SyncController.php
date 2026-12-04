<?php

namespace Tideline\Laravel\Http;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Gate;
use JsonException;
use stdClass;
use Symfony\Component\HttpFoundation\StreamedResponse;
use Tideline\Laravel\ProtocolError;
use Tideline\Laravel\Pull;
use Tideline\Laravel\Push;

/** The protocol's three routes. THIN: parse, ask the host's hooks, call Pull or Push. */
final class SyncController
{
    // docs/protocol.md, "Push", and protocol.schema.json.
    private const MAX_PUSH_COMMANDS = 200;

    private const MAX_PUSH_BYTES = 1024 * 1024;

    private const UUID = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/';

    private const NAME = '/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/';

    private const KIND = '/^[a-z][a-z0-9_]{0,63}$/';

    private const STREAM_POLL_SECONDS = 1;

    // Also how soon a closed stream is noticed: PHP only sees it on a write.
    private const HEARTBEAT_SECONDS = 5;

    public function pull(Request $request): JsonResponse
    {
        $query = self::query($request);
        $one = fn (string $key) => $query[$key][0] ?? null;
        $since = $one('since') ?? '0';
        $limit = $one('limit') ?? (string) Pull::DEFAULT_LIMIT;
        $epoch = $one('epoch');
        if (array_diff(array_keys($query), ['scope', 'since', 'epoch', 'limit'])
            || max(array_map('count', $query) ?: [0]) > 1
            || ! self::isScope($one('scope'))
            // The change log's bigint: past it is malformed, not a reset.
            || filter_var($since, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]) === false
            // Over the cap is read as the cap, not refused.
            || ! ctype_digit($limit) || ltrim($limit, '0') === ''
            || ($epoch !== null && ($epoch === '' || mb_strlen($epoch) > 64))) {
            throw self::malformed('query');
        }
        $scope = $one('scope');
        self::mayRead(self::user($request), $scope);

        return new JsonResponse(Pull::changesSince($scope, (int) $since, (int) $limit, $epoch));
    }

    public function push(Request $request): JsonResponse
    {
        $user = self::user($request);
        // The header stops a large body unparsed; the length catches one sent without it.
        $raw = $request->getContent();
        if ((int) $request->header('content-length') > self::MAX_PUSH_BYTES || strlen($raw) > self::MAX_PUSH_BYTES) {
            throw self::tooLarge(self::MAX_PUSH_BYTES.' bytes');
        }
        try {
            $body = json_decode($raw, false, flags: JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            throw self::malformed('push body');
        }
        if ($body instanceof stdClass && is_array($body->commands ?? null) && count($body->commands) > self::MAX_PUSH_COMMANDS) {
            throw self::tooLarge(self::MAX_PUSH_COMMANDS.' commands');
        }
        $commands = self::commands($body) ?? throw self::malformed('push body');
        self::mayRead($user, $body->scope);
        $writable = Gate::forUser($user)->allows('tideline.write', [$body->scope]);

        return new JsonResponse(['results' => (new Push)->apply($user, $body->scope, $commands, $writable)]);
    }

    public function stream(Request $request): StreamedResponse
    {
        $user = self::user($request);
        $query = self::query($request);
        $scopes = $query['scope'] ?? [];
        if ($scopes === [] || array_keys($query) !== ['scope'] || ! array_all($scopes, self::isScope(...))) {
            throw self::malformed('stream query');
        }
        foreach ($scopes as $scope) {
            self::mayRead($user, $scope);
        }

        return new StreamedResponse(function () use ($scopes): void {
            set_time_limit(0);
            // A buffer that can't be removed (zlib.output_compression) stays; flush() still sends.
            while (ob_get_level() > 0 && @ob_end_flush()) {
            }
            self::events(array_values(array_unique($scopes)), function (string $frame): void {
                echo $frame;
                flush();
            }, function (): bool {
                sleep(self::STREAM_POLL_SECONDS);

                return connection_aborted() === 0;
            });
        }, 200, [
            'Content-Type' => 'text/event-stream',
            'Cache-Control' => 'no-cache',
            // Tells a reverse proxy not to buffer it (keel's footgun 2).
            'X-Accel-Buffering' => 'no',
        ]);
    }

    /**
     * @internal The SSE body: one `seq` event per scope on open, then one each time a scope's
     * position moves, and a `: ping` when quiet. `$wait` sleeps one poll and answers whether the
     * client is still there: PHP only sees it gone at the first write that fails.
     *
     * shortcut: reads every scope's position once a second, and holds a PHP worker and a DB
     * connection for the stream's whole life (keel's footgun 1); serve it from its own worker pool, or move to
     * Redis pub/sub under Octane, when many tabs stay open.
     *
     * @param  list<string>  $scopes
     * @param  callable(string): void  $send
     * @param  callable(): bool  $wait
     */
    public static function events(array $scopes, callable $send, callable $wait): void
    {
        $send(": connected\n\n");
        $sent = [];
        $quiet = 0;
        do {
            $moved = false;
            foreach ($scopes as $scope) {
                [$seq, $epoch] = Pull::position($scope);
                if (($sent[$scope] ?? null) !== [$seq, $epoch]) {
                    $sent[$scope] = [$seq, $epoch];
                    $send("event: seq\ndata: ".json_encode(['scope' => $scope, 'seq' => $seq, 'epoch' => $epoch])."\n\n");
                    $moved = true;
                }
            }
            $quiet = $moved ? 0 : $quiet + 1;
            if ($quiet >= self::HEARTBEAT_SECONDS / self::STREAM_POLL_SECONDS) {
                $send(": ping\n\n");
                $quiet = 0;
            }
        } while ($wait());
    }

    /** The push's commands, checked against protocol.schema.json, or null when malformed. */
    private static function commands(mixed $body): ?array
    {
        if (! self::only($body, ['scope', 'commands']) || ! self::isScope($body->scope ?? null)
            || ! is_array($body->commands ?? null) || $body->commands === [] || ! array_is_list($body->commands)) {
            return null;
        }
        $commands = [];
        foreach ($body->commands as $command) {
            if (! self::only($command, ['id', 'name', 'args', 'base_versions'])
                || ! self::isUuid($command->id ?? null)
                || ! is_string($command->name ?? null) || strlen($command->name) > 64 || ! preg_match(self::NAME, $command->name)
                || ! (($command->args ?? null) instanceof stdClass)) {
                return null;
            }
            $bases = property_exists($command, 'base_versions') ? $command->base_versions : [];
            if (! is_array($bases) || ! array_is_list($bases)) {
                return null;
            }
            foreach ($bases as $ref) {
                if (! self::only($ref, ['kind', 'id', 'version']) || count((array) $ref) !== 3
                    || ! is_string($ref->kind) || ! preg_match(self::KIND, $ref->kind)
                    || ! self::isUuid($ref->id) || ! is_int($ref->version) || $ref->version < 1) {
                    return null;
                }
            }
            $commands[] = [
                'id' => $command->id,
                'name' => $command->name,
                // Nested objects stay stdClass, so `{}` goes back out as `{}`.
                'args' => (array) $command->args,
                'base_versions' => array_map(fn ($ref) => (array) $ref, $bases),
            ];
        }

        return $commands;
    }

    /** A JSON object with no keys but these. */
    private static function only(mixed $value, array $keys): bool
    {
        return $value instanceof stdClass && array_diff(array_map('strval', array_keys((array) $value)), $keys) === [];
    }

    private static function isScope(mixed $scope): bool
    {
        return is_string($scope) && $scope !== '' && mb_strlen($scope) <= 128;
    }

    private static function isUuid(mixed $id): bool
    {
        return is_string($id) && preg_match(self::UUID, $id) === 1;
    }

    /**
     * The query string as `[key => [values…]]`: PHP's own parsing keeps only the last of a
     * repeated key, and the stream takes `scope` more than once.
     */
    private static function query(Request $request): array
    {
        $query = [];
        foreach (explode('&', (string) $request->server->get('QUERY_STRING')) as $pair) {
            if ($pair !== '') {
                [$key, $value] = array_pad(explode('=', $pair, 2), 2, '');
                $query[urldecode($key)][] = urldecode($value);
            }
        }

        return $query;
    }

    private static function user(Request $request): mixed
    {
        return $request->user() ?? throw new ProtocolError(401, 'unauthenticated', 'Sign in first.');
    }

    private static function mayRead(mixed $user, string $scope): void
    {
        if (! Gate::forUser($user)->allows('tideline.read', [$scope])) {
            throw new ProtocolError(403, 'scope_forbidden', "You can't read this scope.");
        }
    }

    private static function malformed(string $what): ProtocolError
    {
        return new ProtocolError(400, 'invalid_request', "Malformed $what.");
    }

    private static function tooLarge(string $what): ProtocolError
    {
        return new ProtocolError(413, 'batch_too_large', "At most $what per push.");
    }
}
