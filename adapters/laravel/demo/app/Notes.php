<?php

namespace App;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Tideline\Laravel\CommandError;
use Tideline\Laravel\Tideline;

/**
 * The demo's notes, as a host app's services and commands: each write in its own
 * transaction, Tideline::recordChange last.
 */
final class Notes
{
    public static function rows(string $scope, array $ids): iterable
    {
        foreach (DB::table('notes')->where('scope', $scope)->whereIn('id', $ids)->get() as $note) {
            yield ['id' => $note->id, 'version' => $note->version, 'data' => ['title' => $note->title]];
        }
    }

    public static function create(mixed $user, string $scope, array $args): array
    {
        [$id, $title] = [self::id($args), self::title($args)];
        DB::transaction(function () use ($scope, $id, $title) {
            DB::table('notes')->insert(['id' => $id, 'scope' => $scope, 'title' => $title, 'version' => 1]);
            Tideline::recordChange($scope, 'note', $id, 1);
        });

        return ['id' => $id];
    }

    public static function rename(mixed $user, string $scope, array $args): void
    {
        [$id, $title] = [self::id($args), self::title($args)];
        DB::transaction(function () use ($scope, $id, $title) {
            $version = self::lock($scope, $id)->version + 1;
            DB::table('notes')->where('id', $id)->update(['title' => $title, 'version' => $version]);
            Tideline::recordChange($scope, 'note', $id, $version);
        });
    }

    public static function delete(mixed $user, string $scope, array $args): void
    {
        $id = self::id($args);
        DB::transaction(function () use ($scope, $id) {
            $version = self::lock($scope, $id)->version + 1;
            DB::table('notes')->where('id', $id)->delete();
            Tideline::recordChange($scope, 'note', $id, $version);
        });
    }

    private static function lock(string $scope, string $id): object
    {
        return DB::table('notes')->where('scope', $scope)->where('id', $id)->lockForUpdate()->first()
            ?? throw new CommandError('not_found', 'No such note.');
    }

    private static function id(array $args): string
    {
        $id = $args['id'] ?? null;
        if (! is_string($id) || ! Str::isUuid($id)) {
            throw new CommandError('invalid_args', 'Needs a note id.');
        }

        return strtolower($id);
    }

    private static function title(array $args): string
    {
        return is_string($args['title'] ?? null) ? $args['title'] : throw new CommandError('invalid_args', 'Needs a title.');
    }
}
