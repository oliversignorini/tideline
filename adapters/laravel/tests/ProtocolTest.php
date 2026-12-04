<?php

namespace Tideline\Laravel\Tests;

use Illuminate\Support\Facades\Route;
use PHPUnit\Framework\Attributes\DataProvider;
use Tideline\Laravel\Tideline;

/** The protocol version (docs/protocol.md, "Versions"), as adapters/django/tests/test_pull.py checks it. */
final class ProtocolTest extends TestCase
{
    protected function defineRoutes($router): void
    {
        parent::defineRoutes($router);
        // As a host mounts it: inside its own auth middleware, which must not answer first.
        $router->middleware('auth')->prefix('guarded')->group(fn () => Tideline::routes());
    }

    public static function routes(): array
    {
        $routes = [];
        foreach (['tideline', 'guarded'] as $base) {
            $routes["$base pull"] = ['get', "/$base/pull?scope=a"];
            $routes["$base push"] = ['post', "/$base/push"];
            $routes["$base stream"] = ['get', "/$base/stream?scope=a"];
        }

        return $routes;
    }

    #[DataProvider('routes')]
    public function test_another_protocol_version_is_426_before_sign_in(string $method, string $path): void
    {
        $response = $this->{$method.'Json'}($path, [], ['tideline-protocol' => (string) (Tideline::PROTOCOL_VERSION + 1)]);

        $response->assertStatus(426)->assertExactJson(['error' => [
            'code' => 'protocol_mismatch',
            'message' => 'This server speaks tideline protocol 1: update the app.',
            'supported' => [Tideline::PROTOCOL_VERSION],
        ]]);
    }

    public function test_the_matching_version_and_none_are_served(): void
    {
        foreach ([[], ['tideline-protocol' => (string) Tideline::PROTOCOL_VERSION]] as $headers) {
            $this->getJson('/tideline/pull?scope=a', [...self::bearer('ann'), ...$headers])->assertOk();
        }
    }
}
