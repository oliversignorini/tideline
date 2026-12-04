<?php

namespace Tideline\Laravel;

use Illuminate\Support\ServiceProvider;
use Tideline\Laravel\Console\CheckIds;

/**
 * Auto-discovered: adds the tideline tables to the host's `php artisan migrate`, and
 * `php artisan tideline:check-ids` (the id rule's check, `Tideline::rows`).
 */
class TidelineServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        $this->loadMigrationsFrom(__DIR__.'/../database/migrations');
        if ($this->app->runningInConsole()) {
            $this->commands([CheckIds::class]);
        }
    }
}
