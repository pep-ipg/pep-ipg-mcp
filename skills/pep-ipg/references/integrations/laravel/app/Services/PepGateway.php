<?php
// app/Services/PepGateway.php — Dorsa client: token cache, purchase, verify, inquiry, reverse.

namespace App\Services;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;
use RuntimeException;

class PepGateway
{
    /** The call did not reach a decision; retry later, never treat as failed. */
    public const RETRYABLE = [500, 13005, 13084, 13085, 13087, 13090, 13091, 13096, 13097];
    private const AUTH_CODES = [401, 13001, 13002, 13004, 13008];

    public function purchase(string $invoice, int $amountRial, string $callbackUrl, string $mobile = '', string $description = ''): array
    {
        if ($amountRial <= 0) {
            throw new RuntimeException('amount must be a positive integer in Rial');
        }

        return $this->call('/api/payment/purchase', [
            'invoice' => $invoice,
            'invoiceDate' => now()->format('Y/m/d'),
            'amount' => $amountRial,
            'callbackApi' => $callbackUrl,
            'mobileNumber' => $mobile,
            'serviceCode' => '8',
            'serviceType' => 'PURCHASE',
            'terminalNumber' => config('pep.terminal'),
            'description' => $description,
        ]);
    }

    public function verifyPayment(string $invoice, string $urlId): array
    {
        return $this->call('/api/payment/verify-payment', ['invoice' => $invoice, 'urlId' => $urlId, 'checkVerify' => true]);
    }

    public function inquiry(string $invoice): array
    {
        return $this->call('/api/payment/payment-inquiry', ['invoiceId' => $invoice, 'checkVerify' => true]);
    }

    public function reverse(string $invoice, string $urlId): array
    {
        return $this->call('/api/payment/reverse-transactions', ['invoice' => $invoice, 'urlId' => $urlId]);
    }

    /** Unique numeric invoice per payment attempt (a retry needs a new invoice, otherwise 13003). */
    public static function newInvoice(): string
    {
        return (string) (int) floor(microtime(true) * 1000) . str_pad((string) random_int(0, 999), 3, '0', STR_PAD_LEFT);
    }

    /** Authenticated call with one re-login on an auth error. Network errors become resultCode 500. */
    public function call(string $path, array $data): array
    {
        try {
            $body = $this->post($path, $data, $this->token());
            if (in_array($body['resultCode'], self::AUTH_CODES, true)) {
                $body = $this->post($path, $data, $this->token(true));
            }

            return $body;
        } catch (ConnectionException|RuntimeException $e) {
            return ['resultCode' => 500, 'resultMsg' => $e->getMessage()];
        }
    }

    private function token(bool $force = false): string
    {
        if ($force) {
            Cache::forget('pep_token');
        }

        return Cache::lock('pep_token_lock', 10)->block(10, function () {
            $cached = Cache::get('pep_token');
            if ($cached) {
                return $cached;
            }
            $body = $this->post('/token/getToken', [
                'username' => config('pep.username'),
                'password' => config('pep.password'),
            ]);
            if (($body['resultCode'] ?? -1) !== 0 || empty($body['token'])) {
                throw new RuntimeException('getToken failed: ' . ($body['resultCode'] ?? '') . ' ' . ($body['resultMsg'] ?? ''));
            }
            $claims = json_decode(base64_decode(strtr(explode('.', $body['token'])[1] ?? '', '-_', '+/')), true);
            $ttl = max(30, (int) ($claims['exp'] ?? (time() + 300)) - time() - 30);
            Cache::put('pep_token', $body['token'], $ttl);

            return $body['token'];
        });
    }

    private function post(string $path, array $data, ?string $token = null): array
    {
        $req = Http::timeout(config('pep.timeout', 15))->acceptJson()->asJson();
        if ($token) {
            $req = $req->withToken($token);
        }
        $res = $req->post(config('pep.base_url') . $path, $data);
        $body = $res->json() ?? ['resultCode' => 500, 'resultMsg' => substr($res->body(), 0, 200)];
        if ($res->status() === 401) {
            $body['resultCode'] = 401;
        }
        $body['resultCode'] = (int) ($body['resultCode'] ?? 500);

        return $body;
    }
}
