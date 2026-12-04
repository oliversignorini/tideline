<?php

namespace Tideline\Laravel\Tests;

use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/** `php artisan tideline:check-ids`: the host's boot-time check that synced ids are stored lower-case. */
final class CheckIdsTest extends TestCase
{
    private static function insertNote(string $id): void
    {
        DB::table('notes')->insert(['id' => $id, 'scope' => 'a', 'title' => 't', 'version' => 1]);
    }

    public function test_passes_when_every_id_is_a_lower_case_uuid(): void
    {
        self::insertNote(self::uuid());

        $this->artisan('tideline:check-ids', ['tables' => ['notes']])->assertExitCode(0);
    }

    public function test_fails_on_an_upper_case_id(): void
    {
        self::insertNote(self::uuid());
        $upper = strtoupper(self::uuid());
        self::insertNote($upper);

        $this->artisan('tideline:check-ids', ['tables' => ['notes']])
            ->expectsOutputToContain("notes.id: '$upper'")
            ->assertExitCode(1);
    }

    public function test_reads_a_named_column_and_fails_on_an_id_that_is_no_uuid(): void
    {
        Schema::create('docs', function (Blueprint $table) {
            $table->string('uuid');
        });
        DB::table('docs')->insert(['uuid' => 'doc-1']);

        $this->artisan('tideline:check-ids', ['tables' => ['notes', 'docs:uuid']])
            ->expectsOutputToContain("docs.uuid: 'doc-1'")
            ->assertExitCode(1);
    }

    public function test_refuses_a_sample_that_reads_no_rows(): void
    {
        $this->artisan('tideline:check-ids', ['tables' => ['notes'], '--sample' => 'all'])->assertExitCode(1);
    }
}
