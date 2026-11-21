<?php
/**
 * Plugin Name: Pasargad IPG for WooCommerce (Dorsa)
 * Description: درگاه پرداخت پاسارگاد (پروتکل Dorsa) برای ووکامرس — verify سمت سرور، reverse در صورت شکست، تعیین تکلیف خودکار.
 * Version: 1.0.0
 * Requires PHP: 7.4
 * WC requires at least: 6.0
 */

defined('ABSPATH') || exit;

add_action('plugins_loaded', function () {
    if (!class_exists('WC_Payment_Gateway')) {
        return;
    }

    class WC_Gateway_Pep_Ipg extends WC_Payment_Gateway
    {
        const RETRYABLE = [500, 13005, 13084, 13085, 13087, 13090, 13091, 13096, 13097];
        const AUTH_CODES = [401, 13001, 13002, 13004, 13008];
        const SETTLED_OK = [13029, 13428];               // already confirmed / already verified → success
        const FINAL_FAIL = [13016, 13025, 13030, 13033];

        public function __construct()
        {
            $this->id = 'pep_ipg';
            $this->method_title = 'درگاه پاسارگاد';
            $this->method_description = 'پرداخت اینترنتی پاسارگاد (Dorsa)';
            $this->has_fields = false;
            $this->init_form_fields();
            $this->init_settings();
            $this->title = $this->get_option('title', 'پرداخت با کارت‌های شتاب (پاسارگاد)');
            $this->enabled = $this->get_option('enabled');

            add_action('woocommerce_update_options_payment_gateways_' . $this->id, [$this, 'process_admin_options']);
            add_action('woocommerce_api_' . $this->id, [$this, 'handle_callback']); // /?wc-api=pep_ipg
        }

        public function init_form_fields()
        {
            $this->form_fields = [
                'enabled' => ['title' => 'فعال', 'type' => 'checkbox', 'default' => 'no'],
                'title' => ['title' => 'عنوان', 'type' => 'text', 'default' => 'پرداخت با کارت‌های شتاب (پاسارگاد)'],
                'base_url' => ['title' => 'Base URL', 'type' => 'text', 'description' => 'آدرس سرویس که هنگام راه‌اندازی ترمینال اعلام شده است'],
                'username' => ['title' => 'نام کاربری', 'type' => 'text'],
                'password' => ['title' => 'رمز عبور', 'type' => 'password'],
                'terminal' => ['title' => 'شماره ترمینال', 'type' => 'text'],
            ];
        }

        /** WooCommerce amount → Rial (integer). */
        public static function to_rial(WC_Order $order): int
        {
            $total = (float) $order->get_total();
            switch (strtoupper($order->get_currency())) {
                case 'IRR': return (int) round($total);
                case 'IRT': return (int) round($total * 10);         // Toman
                case 'IRHR': return (int) round($total * 1000);      // thousand Rial
                case 'IRHT': return (int) round($total * 10000);     // thousand Toman
                default: throw new RuntimeException('Unsupported currency for Pasargad IPG: ' . $order->get_currency());
            }
        }

        public function process_payment($order_id)
        {
            $order = wc_get_order($order_id);
            try {
                $amount = self::to_rial($order);
            } catch (RuntimeException $e) {
                wc_add_notice($e->getMessage(), 'error');
                return ['result' => 'failure'];
            }
            // New invoice per attempt: a retry with the same invoice fails with 13003.
            $invoice = (string) (int) floor(microtime(true) * 1000) . str_pad((string) wp_rand(0, 999), 3, '0', STR_PAD_LEFT);

            $r = $this->call('/api/payment/purchase', [
                'invoice' => $invoice,
                'invoiceDate' => gmdate('Y/m/d'),
                'amount' => $amount,
                'callbackApi' => WC()->api_request_url($this->id),
                'mobileNumber' => (string) $order->get_billing_phone(),
                'serviceCode' => '8',
                'serviceType' => 'PURCHASE',
                'terminalNumber' => (int) $this->get_option('terminal'),
                'description' => 'order ' . $order->get_order_number(),
            ]);
            if ($r['resultCode'] !== 0 || empty($r['data']['url'])) {
                $order->add_order_note('Pasargad purchase failed: ' . $r['resultCode'] . ' ' . ($r['resultMsg'] ?? ''));
                wc_add_notice('خطای درگاه پرداخت (' . $r['resultCode'] . '). دوباره تلاش کنید.', 'error');
                return ['result' => 'failure'];
            }
            $order->update_meta_data('_pep_invoice', $invoice);
            $order->update_meta_data('_pep_url_id', $r['data']['urlId']);
            $order->update_meta_data('_pep_amount_rial', $amount);
            $order->update_status('pending', 'Redirected to Pasargad IPG, invoice ' . $invoice);
            $order->save();

            // Browser redirect keeps the Referer (13402). Make sure no plugin/CDN sets Referrer-Policy: no-referrer.
            return ['result' => 'success', 'redirect' => $r['data']['url']];
        }

        /** GET ?invoiceId=&status=&referenceNumber=&trackId= — verify on the server, never trust status. */
        public function handle_callback()
        {
            $invoice = sanitize_text_field(wp_unslash($_GET['invoiceId'] ?? ''));
            $status = strtolower(sanitize_text_field(wp_unslash($_GET['status'] ?? '')));
            $order = self::order_by_invoice($invoice);
            if (!$order) {
                wp_die('Unknown payment', '', ['response' => 404]);
            }
            if (!$order->is_paid()) {
                if ($status === 'success') {
                    $this->settle($order);
                } elseif ($status !== 'unknown') {                   // failed / cancel / expire
                    $order->update_status('failed', 'Pasargad callback status: ' . $status);
                }                                                     // unknown → cron decides
            }
            wp_safe_redirect($order->is_paid() ? $this->get_return_url($order) : $order->get_checkout_payment_url());
            exit;
        }

        public function settle(WC_Order $order, bool $may_inquire = true): void
        {
            $invoice = $order->get_meta('_pep_invoice');
            $url_id = $order->get_meta('_pep_url_id');
            if ($order->is_paid() || !$invoice || !$url_id) {
                return;
            }
            $v = $this->call('/api/payment/verify-payment', ['invoice' => $invoice, 'urlId' => $url_id, 'checkVerify' => true]);
            $code = $v['resultCode'];

            if ($code === 0 && isset($v['data'])) {
                if ((int) $v['data']['amount'] !== (int) $order->get_meta('_pep_amount_rial')) {
                    $this->call('/api/payment/reverse-transactions', ['invoice' => $invoice, 'urlId' => $url_id]);
                    $order->update_status('failed', 'Amount mismatch, transaction reversed');
                    return;
                }
                $order->update_meta_data('_pep_card', $v['data']['maskedCardNumber'] ?? '');
                $order->payment_complete((string) ($v['data']['referenceNumber'] ?? $invoice));
                $order->add_order_note('Pasargad paid. Ref: ' . ($v['data']['referenceNumber'] ?? '') . ' Track: ' . ($v['data']['trackId'] ?? ''));
                return;
            }
            if (in_array($code, self::SETTLED_OK, true)) {
                $order->payment_complete($invoice);
                return;
            }
            if (in_array($code, self::FINAL_FAIL, true)) {
                $order->update_status('failed', 'Pasargad verify: ' . $code);
                return;
            }
            if ($code === 13075 && $may_inquire) {                   // verify window passed
                $this->resolve_by_inquiry($order, false);
                return;
            }
            $order->add_order_note('Pasargad verify not decided (' . $code . '), will retry');
        }

        public function resolve_by_inquiry(WC_Order $order, bool $may_verify = true): void
        {
            $q = $this->call('/api/payment/payment-inquiry', ['invoiceId' => $order->get_meta('_pep_invoice'), 'checkVerify' => true]);
            if ($q['resultCode'] !== 0 || !isset($q['data']['status'])) {
                return;
            }
            switch ((int) $q['data']['status']) {
                case 0:
                    if ($may_verify) {
                        $this->settle($order, false);
                    }
                    break;
                case 13029:
                case 13034:
                    $order->payment_complete($order->get_meta('_pep_invoice'));
                    break;
                case 13016:
                case 13025:
                case 13033:
                    $order->update_status('failed', 'Pasargad inquiry: ' . $q['data']['status']);
                    break;
            }                                                         // 2 = unknown → next run
        }

        public static function order_by_invoice(string $invoice)
        {
            if ($invoice === '') {
                return null;
            }
            $orders = wc_get_orders(['meta_key' => '_pep_invoice', 'meta_value' => $invoice, 'limit' => 1]);

            return $orders[0] ?? null;
        }

        public function call(string $path, array $data): array
        {
            $body = $this->post($path, $data, $this->token());
            if (in_array($body['resultCode'], self::AUTH_CODES, true)) {
                $body = $this->post($path, $data, $this->token(true));
            }

            return $body;
        }

        private function token(bool $force = false): string
        {
            $cached = $force ? false : get_transient('pep_ipg_token');
            if ($cached) {
                return $cached;
            }
            $body = $this->post('/token/getToken', ['username' => $this->get_option('username'), 'password' => $this->get_option('password')]);
            if ($body['resultCode'] !== 0 || empty($body['token'])) {
                return '';
            }
            $claims = json_decode(base64_decode(strtr(explode('.', $body['token'])[1] ?? '', '-_', '+/')), true);
            set_transient('pep_ipg_token', $body['token'], max(30, (int) ($claims['exp'] ?? (time() + 300)) - time() - 30));

            return $body['token'];
        }

        private function post(string $path, array $data, string $token = ''): array
        {
            $headers = ['Content-Type' => 'application/json'];
            if ($token !== '') {
                $headers['Authorization'] = 'Bearer ' . $token;
            }
            $res = wp_remote_post(rtrim($this->get_option('base_url'), '/') . $path, [
                'headers' => $headers,
                'body' => wp_json_encode($data),
                'timeout' => 15,
            ]);
            if (is_wp_error($res)) {
                return ['resultCode' => 500, 'resultMsg' => $res->get_error_message()];
            }
            $body = json_decode(wp_remote_retrieve_body($res), true) ?: ['resultCode' => 500];
            if ((int) wp_remote_retrieve_response_code($res) === 401) {
                $body['resultCode'] = 401;
            }
            $body['resultCode'] = (int) ($body['resultCode'] ?? 500);

            return $body;
        }
    }

    add_filter('woocommerce_payment_gateways', function ($gateways) {
        $gateways[] = 'WC_Gateway_Pep_Ipg';
        return $gateways;
    });

    // Reconciliation: settle pending orders whose callback never arrived (every 5 minutes).
    add_action('pep_ipg_reconcile', function () {
        $gateway = new WC_Gateway_Pep_Ipg();
        $orders = wc_get_orders([
            'status' => ['pending', 'on-hold'],
            'payment_method' => 'pep_ipg',
            'date_created' => '<' . (time() - 5 * MINUTE_IN_SECONDS),
            'limit' => 100,
        ]);
        foreach ($orders as $order) {
            if ($order->get_meta('_pep_url_id')) {
                $gateway->resolve_by_inquiry($order);
            }
        }
    });
});

add_filter('cron_schedules', function ($s) {
    $s['pep_five_minutes'] = ['interval' => 5 * 60, 'display' => 'Every 5 minutes'];
    return $s;
});
register_activation_hook(__FILE__, function () {
    if (!wp_next_scheduled('pep_ipg_reconcile')) {
        wp_schedule_event(time() + 60, 'pep_five_minutes', 'pep_ipg_reconcile');
    }
});
register_deactivation_hook(__FILE__, function () {
    wp_clear_scheduled_hook('pep_ipg_reconcile');
});
