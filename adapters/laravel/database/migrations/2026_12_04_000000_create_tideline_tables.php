<?php

// The change log behind pull (D7, D8) and the command receipts behind push (D6, D11),
// as tideline_django's models: docs/protocol.md, "Terms".

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('tideline_sync_counters', function (Blueprint $table) {
            $table->string('scope', 128)->primary();
            $table->unsignedBigInteger('last_seq')->default(0);
            // Part of the epoch: Tideline::bumpEpoch moves it when who may see what changes (D9).
            $table->unsignedInteger('epoch_bumps')->default(0);
        });

        Schema::create('tideline_changes', function (Blueprint $table) {
            // Never reused, so the first entry's id names the scope's epoch (Pull::epoch).
            $table->id();
            $table->string('scope', 128);
            $table->unsignedBigInteger('seq');
            $table->string('kind', 64);
            $table->uuid('object_id');
            // The row's version once this change committed: a tombstone's only source.
            $table->unsignedInteger('version');
            $table->unique(['scope', 'seq']);
            $table->index(['scope', 'kind', 'object_id']);
        });

        // Keyed by the client's command id, so a replay gets the same answer. Stored in the
        // command's own transaction: part of the scope's data, so a restore takes it back too.
        Schema::create('tideline_command_receipts', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('scope', 128);
            $table->string('name', 64);
            $table->string('status', 16);
            $table->string('code', 64)->nullable();
            $table->text('message')->nullable();
            $table->json('result')->nullable();
            $table->unsignedBigInteger('seq')->nullable();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('tideline_command_receipts');
        Schema::dropIfExists('tideline_changes');
        Schema::dropIfExists('tideline_sync_counters');
    }
};
