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
        return Controller::auto()->search('title')->defaultSort('title')->unpaginated();
    }

    public function fields(Blueprint $table): void
    {
        $table->string('title')->required()->max(120);
        $table->dateTime('starts_at')->nullable();
        $table->date('starts_on')->nullable();
        $table->time('reminder_at')->nullable();

        $table->exclusive(['starts_at', 'starts_on'], required: true);
    }
}
