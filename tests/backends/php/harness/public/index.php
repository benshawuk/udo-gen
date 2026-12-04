<?php

use Illuminate\Http\Request;
use Illuminate\Support\Carbon;

require __DIR__ . '/../bootstrap/autoload.php';

// The scenario's frozen clock (docs/WIRE.md section 12).
if ($clock = getenv('UDO_CLOCK')) {
    Carbon::setTestNow(Carbon::parse($clock));
}

$app = require __DIR__ . '/../bootstrap/app.php';
$app->handleRequest(Request::capture());
