<?php
// Exercises the generated PHP (the Matter and Invoice model bases and the
// MatterResource) on the real Laravel framework, through Capsule, for
// tests/backends/php/live.test.ts. UDO_LARAVEL_VENDOR names a Laravel app's
// vendor directory, used read-only. Usage:
//   php verify.php <app dir> <driver> <database> setup|issue|check|resource
declare(strict_types=1);

[$self, $appDir, $driver, $database, $mode] = $argv + [null, null, null, null, null];
require getenv('UDO_LARAVEL_VENDOR') . '/autoload.php';
spl_autoload_register(function (string $class) use ($appDir): void {
    if (str_starts_with($class, 'App\\')) {
        $file = $appDir . '/app/' . str_replace('\\', '/', substr($class, 4)) . '.php';
        if (is_file($file)) require $file;
    }
});

use Illuminate\Container\Container;
use Illuminate\Database\Capsule\Manager as Capsule;
use Illuminate\Events\Dispatcher;
use Illuminate\Support\DateFactory;
use Illuminate\Support\Facades\Facade;

$container = new Container();
Container::setInstance($container);
$container->singleton('date', fn () => new DateFactory());
$container->instance('config', new Illuminate\Config\Repository(['app' => ['timezone' => 'UTC']]));
Facade::setFacadeApplication($container);
date_default_timezone_set('UTC');

$capsule = new Capsule($container);
$config = match ($driver) {
    'pgsql' => ['driver' => 'pgsql', 'host' => '127.0.0.1', 'database' => $database, 'username' => getenv('USER'), 'password' => ''],
    'mariadb' => ['driver' => 'mariadb', 'host' => '127.0.0.1', 'port' => 3306, 'database' => $database, 'username' => 'udo_verify',
        'password' => trim(file_get_contents(getenv('HOME') . '/.cache/udo-gen-dev/mariadb-udo-verify.pw'))],
};
$capsule->addConnection($config + ['charset' => $driver === 'pgsql' ? 'utf8' : 'utf8mb4', 'prefix' => '']);
$capsule->setEventDispatcher(new Dispatcher($container));
$capsule->setAsGlobal();
$capsule->bootEloquent();
$db = $capsule->getConnection();

function ok(bool $pass, string $what): void
{
    echo ($pass ? 'PASS ' : 'FAIL ') . $what . "\n";
    if (! $pass) exit(1);
}

if ($mode === 'setup') {
    $schema = $db->getSchemaBuilder();
    foreach (['matters', 'invoices', 'organisations'] as $t) $schema->dropIfExists($t);
    $schema->create('organisations', function ($t) { $t->id(); $t->string('code')->nullable(); });
    $schema->create('matters', function ($t) {
        $t->id(); $t->foreignId('organisation_id'); $t->string('reference')->unique(); $t->string('title');
        $t->date('opened_on')->nullable(); $t->timestamps(); $t->softDeletes();
    });
    $schema->create('invoices', function ($t) { $t->id(); $t->string('number')->unique(); $t->decimal('amount', 10, 2); $t->timestamps(); });
    $db->table('organisations')->insert([['id' => 3, 'code' => 'SCC'], ['id' => 4, 'code' => 'abc']]);
    $db->table('matters')->insert([
        ['organisation_id' => 3, 'reference' => 'scc-2025-0007', 'title' => 'a', 'deleted_at' => null],
        ['organisation_id' => 3, 'reference' => 'scc-2026-0012', 'title' => 'b', 'deleted_at' => '2026-03-01 00:00:00'],
        ['organisation_id' => 4, 'reference' => 'abc-2026-0050', 'title' => 'c', 'deleted_at' => null],
    ]);
    echo "setup done\n";
    exit(0);
}

if ($mode === 'issue') {
    // One store, started at the same moment as its siblings.
    $at = (float) ($argv[5] ?? 0);
    while (microtime(true) < $at) usleep(1000);
    $m = new App\Models\Matter();
    $m->forceFill(['organisation_id' => 3, 'title' => 'parallel']);
    $m->save();
    $i = new App\Models\Invoice();
    $i->forceFill(['amount' => '1']);
    $i->save();
    echo $m->reference . ' ' . $i->number . "\n";
    exit(0);
}

if ($mode === 'check') {
    $count = (int) ($argv[5] ?? 0);
    $refs = $db->table('matters')->where('organisation_id', 3)->orderBy('id')->pluck('reference')->all();
    $year = date('Y');
    $want = ['scc-2025-0007', 'scc-2026-0012'];
    for ($n = 13; $n < 13 + $count; $n++) $want[] = sprintf('scc-%s-%04d', $year, $n);
    $got = $refs; sort($got); sort($want);
    ok($got === $want, "tenant 3 matters issued unique, sequential numbers 13.." . (12 + $count) . ' (' . implode(' ', array_slice($refs, 2)) . ')');
    $inv = $db->table('invoices')->pluck('number')->all(); sort($inv);
    $wantInv = []; for ($n = 1; $n <= $count; $n++) $wantInv[] = sprintf('inv-%s-%04d', $year, $n);
    ok($inv === $wantInv, 'invoices issued unique, sequential numbers 1..' . $count . ' under the table lock');
    exit(0);
}

if ($mode === 'resource') {
    $m = App\Models\Matter::query()->where('reference', 'scc-2025-0007')->firstOrFail();
    $m->opened_on = '2026-03-01';
    $m->save();
    $m = App\Models\Matter::query()->findOrFail($m->id);
    $raw = json_encode(['opened_on' => $m->opened_on]);
    $body = json_encode((new App\Http\Resources\MatterResource($m))->resolve(Illuminate\Http\Request::create('/')));
    echo "raw cast attribute encodes as $raw\nresource body $body\n";
    ok(str_contains($body, '"opened_on":"2026-03-01"'), 'the Resource writes a date field as a bare day');
    ok($m->getRouteKeyName() === 'reference', 'route model binding resolves by reference');
    $bound = (new App\Models\Matter())->resolveRouteBinding('scc-2025-0007');
    ok($bound?->id === $m->id, 'resolveRouteBinding finds the row by its reference');
    ok((new App\Models\Matter())->resolveRouteBinding((string) $m->id) === null, 'resolveRouteBinding finds nothing for the numeric id');
    $given = new App\Models\Matter();
    $given->forceFill(['organisation_id' => 4, 'title' => 'seeded', 'reference' => 'abc-2020-0001']);
    $given->save();
    ok($given->reference === 'abc-2020-0001', 'a reference set before the insert (a seeder) is kept');
    $next = new App\Models\Matter();
    $next->forceFill(['organisation_id' => 4, 'title' => 'next']);
    $next->save();
    ok($next->reference === sprintf('abc-%s-0051', date('Y')), 'tenant 4 numbers on from its own highest, 50: ' . $next->reference);
    exit(0);
}
