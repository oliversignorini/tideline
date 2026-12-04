<?php

// Merged over Laravel's own: the demo's users are bearer tokens (AppServiceProvider).
return [
    'defaults' => ['guard' => 'demo', 'passwords' => 'users'],
    'guards' => ['demo' => ['driver' => 'demo-token']],
];
