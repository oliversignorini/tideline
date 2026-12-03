# The Laravel demo (demo/) on a fresh SQLite database, for conformance.test.ts.
# PHP never runs on the host (ballast's rule): `docker build -t tideline-laravel-demo adapters/laravel`,
# then `docker run -p 4190:8000 tideline-laravel-demo` and `pnpm conformance http://127.0.0.1:4190/api/tideline`.
FROM php:8.4-cli AS php
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*

# The adapter's own checks (`--target check`, package.json's `php` script): Pint, Larastan, PHPUnit.
FROM php AS check
WORKDIR /app
COPY composer.json composer.lock ./
RUN composer install --no-interaction --prefer-dist --no-scripts --no-autoloader
COPY . .
RUN composer dump-autoload

# The demo: the default target, so it stays last.
FROM php AS demo
WORKDIR /app/demo
# Dependencies first, so a source change doesn't download them again.
COPY composer.json /app/
COPY demo/composer.json demo/composer.lock ./
RUN composer install --no-interaction --prefer-dist --no-scripts --no-autoloader
COPY . /app/
RUN mkdir -p storage/framework/cache/data storage/framework/views storage/framework/sessions storage/logs bootstrap/cache \
    && composer install --no-interaction --prefer-dist \
    && touch database/database.sqlite \
    && php artisan migrate --force
ENV LOG_CHANNEL=stderr
# The stream holds a worker per open stream: enough for the suite and a few tabs.
ENV PHP_CLI_SERVER_WORKERS=16
EXPOSE 8000
CMD ["php", "-S", "0.0.0.0:8000", "-t", "public", "public/index.php"]
