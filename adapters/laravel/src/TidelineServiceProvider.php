<?php

namespace Tideline\Laravel;

use Illuminate\Contracts\Http\Kernel;
use Illuminate\Support\ServiceProvider;
use Tideline\Laravel\Http\ProtocolVersion;

/**
 * Auto-discovered: adds the tideline tables to the host's `php artisan migrate`, and runs the
 * protocol version check ahead of the host's auth middleware, so a mismatch is never a 401.
 */
class TidelineServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        $this->loadMigrationsFrom(__DIR__.'/../database/migrations');
        $this->app->make(Kernel::class)->prependToMiddlewarePriority(ProtocolVersion::class);
    }
}
