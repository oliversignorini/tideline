<?php

namespace Tideline\Laravel;

use Illuminate\Support\ServiceProvider;

/** Auto-discovered: adds the tideline tables to the host's `php artisan migrate`. */
class TidelineServiceProvider extends ServiceProvider
{
    public function boot(): void
    {
        $this->loadMigrationsFrom(__DIR__.'/../database/migrations');
    }
}
