<?php

// Runs the app's migrations (php migrate.php), as `php artisan migrate --force` would.

require __DIR__ . '/bootstrap/autoload.php';

$app = require __DIR__ . '/bootstrap/app.php';
$kernel = $app->make(Illuminate\Contracts\Console\Kernel::class);
$status = $kernel->call('migrate', ['--force' => true]);
echo $kernel->output();
exit($status);
