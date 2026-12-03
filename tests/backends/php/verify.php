<?php
// Exercises the generated PHP (the Matter and Invoice model bases and the
// MatterResource) on the real Laravel framework, through Capsule, for
// tests/backends/php/live.test.ts. UDO_LARAVEL_VENDOR names a Laravel app's
// vendor directory, used read-only. Usage:
//   php verify.php <app dir> <driver> <database> setup|issue|hold|check|resource|stale|retry|days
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
// The bare-day check runs east of Greenwich, where a day sent as an instant
// reads as the day before; everything else in UTC.
$timezone = $mode === 'days' ? 'Australia/Sydney' : 'UTC';
$container->instance('config', new Illuminate\Config\Repository(['app' => ['timezone' => $timezone]]));
Facade::setFacadeApplication($container);
date_default_timezone_set($timezone);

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
    foreach (['hearings', 'matters', 'invoices', 'organisations'] as $t) $schema->dropIfExists($t);
    $schema->create('organisations', function ($t) { $t->id(); $t->string('code')->nullable(); });
    $schema->create('matters', function ($t) {
        $t->id(); $t->foreignId('organisation_id'); $t->string('reference')->unique(); $t->string('title');
        $t->date('opened_on')->nullable(); $t->timestamps(); $t->softDeletes();
    });
    $schema->create('invoices', function ($t) { $t->id(); $t->string('number')->unique(); $t->decimal('amount', 10, 2); $t->timestamps(); });
    $schema->create('hearings', function ($t) {
        $t->id(); $t->foreignId('matter_id'); $t->date('held_on')->nullable(); $t->date('listed_on')->nullable(); $t->timestamps();
    });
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

if ($mode === 'hold') {
    // A sibling store that keeps the tenant row locked for a while after
    // issuing, so another store waits on the lock and must read after it.
    $db->transaction(function (): void {
        $m = new App\Models\Matter();
        $m->forceFill(['organisation_id' => 3, 'title' => 'held']);
        $m->save();
        echo $m->reference . "\n";
        usleep(1_500_000);
    });
    exit(0);
}

function sibling(string $mode): string
{
    global $argv;
    $cmd = array_merge([PHP_BINARY, __FILE__], array_slice($argv, 1, 3), [$mode, '0']);
    $out = [];
    exec(implode(' ', array_map('escapeshellarg', $cmd)) . ' 2>&1', $out, $status);
    if ($status !== 0) { echo implode("\n", $out) . "\n"; exit(1); }

    return trim(implode("\n", $out));
}

if ($mode === 'stale') {
    $year = date('Y');
    // The reviewer's case: the store runs inside a transaction that has
    // already read (a REPEATABLE READ snapshot on MariaDB) while another
    // process issues. A plain max read would see the old snapshot and issue
    // a number already taken (1062). The locking read sees the latest rows,
    // as MySQL does and MariaDB with innodb_snapshot_isolation off; MariaDB
    // 11.6 and later, where it is on by default, refuses the locking read of
    // a row newer than the snapshot with 1020, a concurrency error, so the
    // caller's transaction retries from a fresh snapshot.
    $nested = function (int $n) use ($db, $driver, $year): void {
        $attempts = 0;
        [$m, $i, $siblingRefs] = $db->transaction(function () use ($db, &$attempts): array {
            $attempts++;
            App\Models\Matter::query()->count();
            App\Models\Invoice::query()->count();
            $siblingRefs = $attempts === 1 ? sibling('issue') : null;
            $m = new App\Models\Matter();
            $m->forceFill(['organisation_id' => 3, 'title' => 'nested']);
            $m->save();
            $i = new App\Models\Invoice();
            $i->forceFill(['amount' => '2']);
            $i->save();

            return [$m->reference, $i->number, $siblingRefs];
        }, 3);
        $refused = $driver === 'mariadb' && (int) $db->selectOne('select @@innodb_snapshot_isolation as v')->v === 1;
        $want = sprintf('scc-%1$s-%2$04d inv-%1$s-%3$04d', $year, 13 + $n, $n + 1);
        ok("$m $i" === $want, "a store in a transaction that had already read issues the next numbers after a sibling's $siblingRefs: $m $i");
        ok($attempts === ($refused ? 2 : 1), $refused
            ? 'MariaDB refused the stale locking read once (1020), and the retry read afresh'
            : 'the locking read saw the sibling\'s row at once');
    };
    if ($driver === 'mariadb') {
        $db->statement('SET SESSION innodb_snapshot_isolation = OFF'); // as MySQL behaves
        $nested(1);
        $db->statement('SET SESSION innodb_snapshot_isolation = ON'); // MariaDB 11.6+ default
        $nested(3);
    } else {
        $nested(1);
        $nested(3);
    }

    // A server whose default isolation is REPEATABLE READ: the store opens
    // the transaction itself and waits on the tenant lock a sibling holds.
    $db->statement($driver === 'pgsql'
        ? 'SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL REPEATABLE READ'
        : 'SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    $cmd = array_merge([PHP_BINARY, __FILE__], array_slice($argv, 1, 3), ['hold']);
    $hold = proc_open($cmd, [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
    usleep(500_000);
    $waited = new App\Models\Matter();
    $waited->forceFill(['organisation_id' => 3, 'title' => 'waited']);
    $waited->save();
    $held = trim(stream_get_contents($pipes[1]) . stream_get_contents($pipes[2]));
    ok(proc_close($hold) === 0 && $held === sprintf('scc-%s-0017', $year), "a sibling held the tenant lock after issuing $held");
    ok($waited->reference === sprintf('scc-%s-0018', $year), "a store that waited on the lock reads after it, at REPEATABLE READ by default: {$waited->reference}");
    $refs = $db->table('matters')->where('organisation_id', 3)->pluck('reference')->all();
    ok(count($refs) === count(array_unique($refs)), 'no reference was issued twice');
    exit(0);
}

if ($mode === 'retry') {
    // A deadlock thrown once after the insert: the transaction retries, and
    // the retry must insert again rather than update the rolled-back row.
    $thrown = false;
    App\Models\Matter::created(function () use (&$thrown): void {
        if (! $thrown) {
            $thrown = true;
            throw new RuntimeException('Deadlock found when trying to get lock; try restarting transaction');
        }
    });
    $m = new App\Models\Matter();
    $m->forceFill(['organisation_id' => 4, 'title' => 'retried']);
    ok($m->save() && $thrown, 'the save succeeded after one deadlock');
    $row = $db->table('matters')->where('id', $m->id)->first();
    ok($row !== null && $row->reference === $m->reference && $row->title === 'retried', "the retried insert wrote the row ({$m->reference}, id {$m->id})");
    ok($m->exists && $m->wasRecentlyCreated, 'the model knows it was created');
    ok($m->reference === sprintf('abc-%s-0051', date('Y')), 'the retry issued afresh, the rolled-back number reused: ' . $m->reference);
    ok($db->table('matters')->where('organisation_id', 4)->count() === 2, 'exactly one row was inserted');

    App\Models\Matter::created(function (): void {
        throw new RuntimeException('a listener failed');
    });
    $failed = new App\Models\Matter();
    $failed->forceFill(['organisation_id' => 4, 'title' => 'failed']);
    try {
        $failed->save();
        ok(false, 'a failing listener fails the save');
    } catch (RuntimeException) {
    }
    ok(! $failed->exists && $failed->id === null && $failed->reference === null, 'a save that fails leaves the model as it was');
    exit(0);
}

if ($mode === 'days') {
    // Australia/Sydney: Laravel's own date cast would print each day as the
    // evening before in UTC.
    $m = App\Models\Matter::query()->where('reference', 'scc-2025-0007')->firstOrFail();
    $m->opened_on = '2026-03-01';
    $m->save();
    $h = new App\Models\Hearing();
    $h->forceFill(['matter_id' => $m->id, 'held_on' => '2026-03-02', 'listed_on' => '2026-03-03']);
    $h->save();
    $h = App\Models\Hearing::query()->with('matter')->findOrFail($h->id);
    $request = Illuminate\Http\Request::create('/');
    $body = json_encode((new App\Http\Resources\HearingResource($h))->resolve($request));
    $array = json_encode($h->toArray());
    echo "resource body $body\ntoArray $array\n";
    foreach (['resource' => $body, 'toArray()' => $array] as $path => $json) {
        ok(str_contains($json, '"held_on":"2026-03-02"'), "$path: a date with no cast is a bare day");
        ok(str_contains($json, '"listed_on":"2026-03-03"'), "$path: a date with its own immutable_date cast is a bare day");
        ok(str_contains($json, '"opened_on":"2026-03-01"'), "$path: a date inside the eager-loaded related object is a bare day");
    }
    ok(json_encode($h->held_on) === '"2026-03-02"', 'the cast attribute itself JSON-encodes as a bare day');
    ok($h->listed_on instanceof Carbon\CarbonImmutable && $h->listed_on->format('Y-m-d H:i e') === '2026-03-03 00:00 Australia/Sydney', 'immutable_date still hands out a CarbonImmutable at local midnight');
    ok(json_encode($m->toArray()['opened_on']) === '"2026-03-01"', 'the model toArray() writes a bare day');
    $h->held_on = Illuminate\Support\Carbon::parse('2026-03-05 00:00', 'Australia/Sydney');
    ok(json_encode($h->held_on) === '"2026-03-05"', 'an assigned Carbon is not cached: it reads back as a bare day');
    $h->save();
    ok($db->table('hearings')->where('id', $h->id)->value('held_on') === '2026-03-05', 'the day is stored as written');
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
