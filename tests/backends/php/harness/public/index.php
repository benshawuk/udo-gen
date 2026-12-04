<?php

use Illuminate\Auth\GenericUser;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;

require __DIR__ . '/../bootstrap/autoload.php';

// The scenario's frozen clock (docs/WIRE.md section 12).
if ($clock = getenv('UDO_CLOCK')) {
    Carbon::setTestNow(Carbon::parse($clock));
}

$app = require __DIR__ . '/../bootstrap/app.php';

// The scenario's signed-in user (its authUserId), whom an ownedBy model's
// rows belong to: no guard authenticates anyone in this bare app.
if ($user = getenv('UDO_AUTH_USER')) {
    $app->booted(function ($app) use ($user): void {
        $app['auth']->guard()->setUser(new GenericUser(['id' => (int) $user]));
    });
}

$app->handleRequest(Request::capture());
