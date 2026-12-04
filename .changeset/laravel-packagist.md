---
"@tideline/laravel": patch
---

`tideline/laravel` ships on Packagist at the shared version, and `php artisan tideline:check-ids <table>…` fails when a synced table stores an id that is not a lower-case UUID.
