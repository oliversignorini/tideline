<?php

namespace Tideline\Laravel;

use Illuminate\Contracts\Http\Kernel;
use Illuminate\Support\ServiceProvider;
use Tideline\Laravel\Console\CheckIds;
use Tideline\Laravel\Http\ProtocolVersion;

/**
 * Auto-discovered: adds the tideline tables to the host's `php artisan migrate`, runs the
 * protocol version check ahead of the host's auth middleware, so a mismatch is never a 401,
 * and adds `php artisan tideline:check-ids` (the id rule's check, `Tideline::rows`).
 */
class TidelineServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        $this->loadMigrationsFrom(__DIR__.'/../database/migrations');
        $this->app->make(Kernel::class)->prependToMiddlewarePriority(ProtocolVersion::class);
        if ($this->app->runningInConsole()) {
            $this->commands([CheckIds::class]);
        }
    }
}
