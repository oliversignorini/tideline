<?php

namespace Tideline\Laravel;

use Illuminate\Database\Query\Builder;
use Illuminate\Support\Facades\DB;

/** Reads for pull and the stream: docs/protocol.md, "Pull", ported from tideline_django's selectors. */
final class Pull
{
    public const DEFAULT_LIMIT = 500;

    public const MAX_LIMIT = 2000;

    private static function log(string $scope): Builder
    {
        return DB::table('tideline_changes')->where('scope', $scope);
    }

    private static function epoch(string $scope): string
    {
        // The log's first entry is new whenever the data is replaced. An empty scope still
        // needs an epoch; "0" is no entry's id.
        $first = self::log($scope)->orderBy('seq')->value('id');
        $bumps = DB::table('tideline_sync_counters')->where('scope', $scope)->value('epoch_bumps');

        return ((int) $first).'.'.((int) $bumps);
    }

    /** @return array{int, string} where `$scope` is now: its last `seq` and its epoch. */
    public static function position(string $scope): array
    {
        return [(int) self::log($scope)->max('seq'), self::epoch($scope)];
    }

    /**
     * One page of `$scope`'s change log after `$since`, at most `$limit` entries, as a
     * PullResponse. A row changed several times appears once; a row that no longer exists is
     * a tombstone in `deleted`. A client whose `$epoch` is missing or stale, or whose `$since`
     * is past the last change, reads from 0 again with `reset`.
     */
    public static function changesSince(string $scope, int $since, int $limit, ?string $epoch): array
    {
        $currentEpoch = self::epoch($scope);
        $reset = $since > 0 && ($epoch !== $currentEpoch || ! self::log($scope)->where('seq', '>=', $since)->exists());
        if ($reset) {
            $since = 0;
        }
        $limit = min($limit, self::MAX_LIMIT);
        $entries = self::log($scope)->where('seq', '>', $since)->orderBy('seq')
            ->limit($limit + 1)->get(['seq', 'kind', 'object_id'])->all();
        $hasMore = count($entries) > $limit;
        $entries = array_slice($entries, 0, $limit);

        // The rows this page names, by kind, in first-change order.
        $named = [];
        foreach ($entries as $entry) {
            $named[$entry->kind][strtolower($entry->object_id)] = true;
        }
        $rows = [];
        $deleted = [];
        foreach ($named as $kind => $ids) {
            $ids = array_map('strval', array_keys($ids));
            $live = [];
            foreach (Tideline::liveRows($kind, $scope, $ids) as $row) {
                $live[strtolower((string) $row['id'])] = $row;
            }
            // A tombstone takes the delete's version, which may lie past this page.
            $goneIds = array_values(array_diff($ids, array_map('strval', array_keys($live))));
            $gone = $goneIds === [] ? [] : self::log($scope)->where('kind', $kind)->whereIn('object_id', $goneIds)
                ->groupBy('object_id')->selectRaw('object_id, max(version) as last')->pluck('last', 'object_id')->all();
            foreach ($ids as $id) {
                if (isset($live[$id])) {
                    $row = $live[$id];
                    $rows[] = ['kind' => $kind, 'id' => $id, 'version' => (int) $row['version'], 'data' => (object) $row['data']];
                } else {
                    $deleted[] = ['kind' => $kind, 'id' => $id, 'version' => (int) $gone[$id]];
                }
            }
        }

        return [
            'scope' => $scope,
            'seq' => $entries === [] ? $since : (int) end($entries)->seq,
            'epoch' => $currentEpoch,
            'has_more' => $hasMore,
            'reset' => $reset,
            'rows' => $rows,
            'deleted' => $deleted,
        ];
    }
}
