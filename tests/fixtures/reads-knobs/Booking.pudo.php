<?php

// PUDO twin of Booking.udo.json.

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Resource;

class Booking extends Resource
{
    protected bool $timestamps = false;

    public function controller(): Controller
    {
        return Controller::auto()->scopes('upcoming')->search('title')->defaultSort('title')->unpaginated()->ownedBy('owner_id');
    }

    public function fields(Blueprint $table): void
    {
        $table->string('title')->required()->max(120);
        $table->foreignId('owner_id')->nullable()->references('users.id');
        $table->dateTime('starts_at')->nullable();
        $table->date('starts_on')->nullable();
        $table->time('reminder_at')->nullable();
        $table->foreignId('berth_id')->nullable()->references('berths.id');
        $table->foreignId('supplier_id')->nullable()->references('suppliers.id');

        $table->exclusive(['starts_at', 'starts_on'], required: true);
        $table->exclusive(['berth_id', 'supplier_id']);
    }
}
