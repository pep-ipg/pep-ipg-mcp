<?php
// Add to routes/web.php

use App\Http\Controllers\PaymentController;
use Illuminate\Support\Facades\Route;

Route::post('/pay/{order}', [PaymentController::class, 'pay'])->name('pep.pay');
// The gateway sends the user back with GET ?invoiceId=&status=&referenceNumber=&trackId=
Route::get('/payment/callback', [PaymentController::class, 'callback'])->name('pep.callback');

// routes/console.php (Laravel 11+) — settle payments whose callback never arrived:
// use Illuminate\Support\Facades\Schedule;
// Schedule::command('pep:reconcile')->everyFiveMinutes()->withoutOverlapping();
