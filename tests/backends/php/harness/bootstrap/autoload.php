<?php

// The vendor directory of any Laravel 13 app (UDO_LARAVEL_VENDOR, read only),
// with App\ classes taken from this app first, never from the app whose
// vendor directory this borrows.
require getenv('UDO_LARAVEL_VENDOR') . '/autoload.php';

spl_autoload_register(function (string $class): void {
    if (str_starts_with($class, 'App\\')) {
        $file = dirname(__DIR__) . '/app/' . str_replace('\\', '/', substr($class, 4)) . '.php';
        if (is_file($file)) {
            require $file;
        }
    }
}, true, true);
