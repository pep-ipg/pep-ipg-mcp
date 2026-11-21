<?php
// One row per payment attempt. A retry creates a new row with a new invoice.

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('pep_payments', function (Blueprint $table) {
            $table->id();
            $table->foreignId('order_id')->index();
            $table->string('invoice', 32)->unique();
            $table->unsignedBigInteger('amount_rial');
            $table->string('url_id', 128)->nullable();
            $table->string('status', 16)->default('pending')->index(); // pending | paid | failed | reversed
            $table->string('reference_number', 32)->nullable();
            $table->string('track_id', 32)->nullable();
            $table->string('masked_card', 32)->nullable();
            $table->timestamps();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('pep_payments');
    }
};
