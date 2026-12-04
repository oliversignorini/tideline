<?php

use Illuminate\Support\Facades\Route;
use Tideline\Laravel\Tideline;

// Base URL /api/tideline. The default guard is the demo's bearer token (config/auth.php).
Route::prefix('tideline')->group(fn () => Tideline::routes());
