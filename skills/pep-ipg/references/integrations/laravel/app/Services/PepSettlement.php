<?php
// app/Services/PepSettlement.php — decides what happens to a pending payment.
// Used by the callback and by `php artisan pep:reconcile`. Safe to run repeatedly.

namespace App\Services;

use App\Models\PepPayment;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Throwable;

class PepSettlement
{
    private const SETTLED_OK = [13029, 13428];               // already confirmed / already verified → success
    private const FINAL_FAIL = [13016, 13025, 13030, 13033];

    public function __construct(private PepGateway $pep)
    {
    }

    /** Verify on the server. Never trust status=success from the query string. */
    public function settle(PepPayment $p): string
    {
        if ($p->status !== 'pending' || ! $p->url_id) {
            return $p->status;
        }
        $v = $this->pep->verifyPayment($p->invoice, $p->url_id);
        $code = $v['resultCode'];

        if ($code === 0 && isset($v['data'])) {
            if ((int) $v['data']['amount'] !== (int) $p->amount_rial) {
                Log::error('pep: amount mismatch, reversing', ['invoice' => $p->invoice, 'paid' => $v['data']['amount']]);
                $this->pep->reverse($p->invoice, $p->url_id);
                $p->transitionFromPending(['status' => 'reversed']);

                return 'reversed';
            }

            return $this->markPaidAndDeliver($p, [
                'reference_number' => $v['data']['referenceNumber'] ?? null,
                'track_id' => $v['data']['trackId'] ?? null,
                'masked_card' => $v['data']['maskedCardNumber'] ?? null,
            ]);
        }
        if (in_array($code, self::SETTLED_OK, true)) {
            return $this->markPaidAndDeliver($p, []);
        }
        if (in_array($code, self::FINAL_FAIL, true)) {
            $p->transitionFromPending(['status' => 'failed']);

            return 'failed';
        }
        if ($code === 13075) {                               // verify window passed
            return $this->resolveByInquiry($p, false);
        }
        Log::warning('pep: verify not decided, will retry', ['invoice' => $p->invoice, 'code' => $code]);

        return 'pending';
    }

    public function resolveByInquiry(PepPayment $p, bool $mayVerify = true): string
    {
        if (! $p->url_id) {                                  // purchase never succeeded
            $p->transitionFromPending(['status' => 'failed']);

            return 'failed';
        }
        $q = $this->pep->inquiry($p->invoice);
        if ($q['resultCode'] !== 0 || ! isset($q['data']['status'])) {
            return 'pending';
        }

        return match ((int) $q['data']['status']) {
            0 => $mayVerify ? $this->settle($p) : 'pending',  // paid, not verified yet
            13029, 13034 => $this->markPaidAndDeliver($p, []),
            13016, 13025, 13033 => $p->transitionFromPending(['status' => 'failed']) ? 'failed' : $p->status,
            default => 'pending',                            // 2 = unknown → later
        };
    }

    private function markPaidAndDeliver(PepPayment $p, array $extra): string
    {
        if (! $p->transitionFromPending(['status' => 'paid'] + $extra)) {
            return $p->status;                               // another request already handled it
        }
        try {
            $this->fulfill($p);

            return 'paid';
        } catch (Throwable $e) {
            // Fulfilment failed after a successful verify: return the money (reverse window, default 25 min).
            Log::error('pep: fulfilment failed, reversing', ['invoice' => $p->invoice, 'error' => $e->getMessage()]);
            $r = $this->pep->reverse($p->invoice, $p->url_id);
            if ($r['resultCode'] === 0) {
                $p->update(['status' => 'reversed']);

                return 'reversed';
            }
            Log::critical('pep: reverse failed, refund manually', ['invoice' => $p->invoice, 'code' => $r['resultCode']]);

            return 'paid';
        }
    }

    /** Your business logic: mark the order paid, send the receipt, ... Throw to trigger a reverse. */
    protected function fulfill(PepPayment $p): void
    {
        DB::table('orders')->where('id', $p->order_id)->update(['status' => 'paid', 'updated_at' => now()]);
    }
}
