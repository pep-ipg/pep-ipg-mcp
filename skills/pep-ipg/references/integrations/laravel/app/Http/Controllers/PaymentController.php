<?php
// app/Http/Controllers/PaymentController.php
// Checkout page: <form method="POST" action="{{ route('pep.pay', $order) }}">@csrf<button>پرداخت</button></form>

namespace App\Http\Controllers;

use App\Models\Order;
use App\Models\PepPayment;
use App\Services\PepGateway;
use App\Services\PepSettlement;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;

class PaymentController extends Controller
{
    public function pay(Order $order, PepGateway $pep)
    {
        $payment = PepPayment::create([
            'order_id' => $order->id,
            'invoice' => PepGateway::newInvoice(),
            'amount_rial' => (int) $order->amount_rial,   // Rial, integer. Toman × 10.
            'status' => 'pending',
        ]);

        $r = $pep->purchase($payment->invoice, $payment->amount_rial, route('pep.callback'), (string) ($order->mobile ?? ''), "order {$order->id}");
        if ($r['resultCode'] !== 0 || empty($r['data']['url'])) {
            $payment->update(['status' => 'failed']);
            Log::error('pep: purchase failed', ['invoice' => $payment->invoice, 'code' => $r['resultCode'], 'msg' => $r['resultMsg'] ?? null]);

            return back()->withErrors(['payment' => "خطای درگاه ({$r['resultCode']}). دوباره تلاش کنید."]);
        }
        $payment->update(['url_id' => $r['data']['urlId']]);

        // The gateway checks the Referer (13402): never send "no-referrer" on the way to the payment page.
        return redirect()->away($r['data']['url'])->header('Referrer-Policy', 'origin-when-cross-origin');
    }

    public function callback(Request $request, PepSettlement $settlement)
    {
        $payment = PepPayment::where('invoice', (string) $request->query('invoiceId'))->firstOrFail();
        $status = strtolower((string) $request->query('status'));

        if ($payment->status === 'pending') {
            if ($status === 'success') {
                $settlement->settle($payment);
            } elseif ($status !== 'unknown') {                // failed / cancel / expire
                $payment->transitionFromPending(['status' => 'failed']);
            }                                                 // unknown → pep:reconcile decides
        }
        $payment->refresh();

        return redirect()->route('orders.show', $payment->order_id)->with('payment_status', $payment->status);
    }
}
