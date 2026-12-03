<?php

namespace Tideline\Laravel\Tests;

use App\Providers\AppServiceProvider;
use Illuminate\Foundation\Http\Events\RequestHandled;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use Orchestra\Testbench\TestCase as Testbench;
use Symfony\Component\HttpFoundation\Response;
use Tideline\Laravel\Tideline;
use Tideline\Laravel\TidelineServiceProvider;

/**
 * The adapter inside the notes demo's hooks (demo/app), on a fresh in-memory SQLite database per
 * test. Not wrapped in a transaction: recordChange refuses to run outside one, and that is under test.
 */
abstract class TestCase extends Testbench
{
    protected function getPackageProviders($app): array
    {
        return [TidelineServiceProvider::class, AppServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $app['config']->set('database.default', 'testing');
        $app['config']->set('auth.defaults.guard', 'demo');
        $app['config']->set('auth.guards.demo', ['driver' => 'demo-token']);
    }

    protected function defineDatabaseMigrations(): void
    {
        $this->loadMigrationsFrom(__DIR__.'/../database/migrations');
        $this->loadMigrationsFrom(__DIR__.'/../demo/database/migrations');
    }

    protected function defineRoutes($router): void
    {
        $router->prefix('tideline')->group(fn () => Tideline::routes());
    }

    protected function setUp(): void
    {
        parent::setUp();
        // Each request signs in afresh: the guard would keep the last request's user.
        $this->app['events']->listen(RequestHandled::class, fn () => $this->app['auth']->forgetGuards());
    }

    protected static function uuid(): string
    {
        return (string) Str::uuid7();
    }

    /** @param  TestResponse<Response>  $response */
    protected static function error(TestResponse $response): array
    {
        return [$response->status(), $response->json('error.code')];
    }

    protected static function bearer(?string $user): array
    {
        return $user === null ? [] : ['Authorization' => "Bearer $user"];
    }
}
