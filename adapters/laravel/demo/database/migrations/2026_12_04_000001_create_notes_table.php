<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('notes', function (Blueprint $table) {
            // Client-generated UUIDv7 (D11).
            $table->uuid('id')->primary();
            $table->string('scope', 128)->index();
            $table->text('title');
            $table->unsignedInteger('version')->default(1);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('notes');
    }
};
