<?php

// Merged over Laravel's own. Concurrent pushes queue for SQLite's write lock instead of
// failing: every push transaction writes first, so the busy timeout applies.
return [
    'connections' => [
        'sqlite' => [
            'driver' => 'sqlite',
            'database' => env('DB_DATABASE', database_path('database.sqlite')),
            'prefix' => '',
            'foreign_key_constraints' => true,
            'busy_timeout' => 20000,
            'journal_mode' => 'wal',
            'synchronous' => 'normal',
        ],
    ],
];
