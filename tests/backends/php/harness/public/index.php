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

// The signed-in user, whom an ownedBy model's rows belong to: no guard
// authenticates anyone in this bare app. A request names its user in
// X-Udo-User (an id, or `guest` for nobody); without the header it is the
// scenario's authUserId.
$header = $_SERVER['HTTP_X_UDO_USER'] ?? null;
$user = $header === null ? getenv('UDO_AUTH_USER') : (ctype_digit($header) ? $header : false);
if ($user) {
    $app->booted(function ($app) use ($user): void {
        $app['auth']->guard()->setUser(new GenericUser(['id' => (int) $user]));
    });
}

$app->handleRequest(Request::capture());
