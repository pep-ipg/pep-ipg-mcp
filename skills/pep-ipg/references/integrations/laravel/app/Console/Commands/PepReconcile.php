<?php
// app/Console/Commands/PepReconcile.php — schedule every 5 minutes.
// Settles payments whose user closed the browser or whose callback failed.

namespace App\Console\Commands;

use App\Models\PepPayment;
use App\Services\PepSettlement;
use Illuminate\Console\Command;

class PepReconcile extends Command
{
    protected $signature = 'pep:reconcile {--older-than=5 : minutes since the payment was created}';

    protected $description = 'Settle pending Pasargad IPG payments with payment-inquiry';

    public function handle(PepSettlement $settlement): int
    {
        $pending = PepPayment::where('status', 'pending')
            ->where('created_at', '<', now()->subMinutes((int) $this->option('older-than')))
            ->orderBy('id')
            ->limit(500)
            ->get();

        foreach ($pending as $payment) {
            $this->line("{$payment->invoice}: " . $settlement->resolveByInquiry($payment));
        }

        return self::SUCCESS;
    }
}
