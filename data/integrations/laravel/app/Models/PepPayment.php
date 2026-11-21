<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

class PepPayment extends Model
{
    protected $fillable = [
        'order_id', 'invoice', 'amount_rial', 'url_id', 'status',
        'reference_number', 'track_id', 'masked_card',
    ];

    /** Atomically move out of "pending". Returns true only for the request that won. */
    public function transitionFromPending(array $attributes): bool
    {
        $won = static::whereKey($this->getKey())->where('status', 'pending')->update($attributes) === 1;
        $this->refresh();

        return $won;
    }
}
