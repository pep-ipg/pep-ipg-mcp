<?php
// config/pep.php — Pasargad IPG (Dorsa). Values come from .env.

return [
    'base_url' => rtrim((string) env('PEP_BASE_URL', ''), '/'),
    'username' => env('PEP_USERNAME'),
    'password' => env('PEP_PASSWORD'),
    'terminal' => (int) env('PEP_TERMINAL'),
    'timeout' => 15,
];
