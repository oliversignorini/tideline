<?php

namespace Tideline\Laravel\Console;

use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;

/**
 * The id rule's boot-time check (`Tideline::rows`): fails when a synced table stores an id that
 * is not a lower-case UUID. Run it in the host's deploy, after `migrate`.
 */
final class CheckIds extends Command
{
    protected $signature = 'tideline:check-ids
        {tables* : Each synced table, as `table` or `table:column` (default column `id`)}
        {--sample=1000 : Rows read per table}';

    protected $description = 'Fail when a synced table stores an id that is not a lower-case UUID';

    // protocol.schema.json's Uuid, as Tideline::recordChange checks it.
    private const UUID = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/';

    public function handle(): int
    {
        $bad = 0;
        foreach ((array) $this->argument('tables') as $spec) {
            [$table, $column] = array_pad(explode(':', (string) $spec, 2), 2, 'id');
            // shortcut: the first --sample rows only, not the whole table; scan in chunks if a host needs a full proof.
            foreach (DB::table($table)->limit((int) $this->option('sample'))->pluck($column) as $id) {
                if (preg_match(self::UUID, (string) $id) !== 1) {
                    $this->error("$table.$column: '$id' is not a lower-case UUID");
                    $bad++;
                }
            }
        }
        if ($bad > 0) {
            $this->line('Store synced ids as lower-case UUIDs: the rows hook must find every id the change log names.');

            return self::FAILURE;
        }
        $this->info('Every sampled id is a lower-case UUID.');

        return self::SUCCESS;
    }
}
