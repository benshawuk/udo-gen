<?php
// Exercises the generated PHP (the Matter and Invoice model bases and the
// MatterResource; for the model-types contract, the corpus's models,
// migrations and resources) on the real Laravel framework, through Capsule,
// for tests/backends/php/live.test.ts. UDO_LARAVEL_VENDOR names a Laravel
// app's vendor directory, used read-only. Usage:
//   php verify.php <app dir> <driver> <database> setup|issue|hold|check|resource|stale|retry|days
//   php verify.php <app dir> <driver> <database> contract|encoders|unfinished|reads|writes|scopes
declare(strict_types=1);

[$self, $appDir, $driver, $database, $mode] = $argv + [null, null, null, null, null];
require getenv('UDO_LARAVEL_VENDOR') . '/autoload.php';
// Prepended, so App\ classes come from the generated app, never from the app
// whose vendor directory this borrows.
spl_autoload_register(function (string $class) use ($appDir): void {
    if (str_starts_with($class, 'App\\')) {
        $file = $appDir . '/app/' . str_replace('\\', '/', substr($class, 4)) . '.php';
        if (is_file($file)) require $file;
    }
}, true, true);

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
$timezone = in_array($mode, ['days', 'contract'], true) ? 'Australia/Sydney' : 'UTC';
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
// What the generated migrations and a resource response reach through the
// container: the schema builder, the response factory's json(), and the
// translator a paginated response's link labels read.
$container->instance('db', $capsule->getDatabaseManager());
$container->bind('db.schema', fn () => $db->getSchemaBuilder());
$container->instance('translator', new Illuminate\Translation\Translator(new Illuminate\Translation\ArrayLoader(), 'en'));
$container->instance(
    Illuminate\Contracts\Routing\ResponseFactory::class,
    (new ReflectionClass(Illuminate\Routing\ResponseFactory::class))->newInstanceWithoutConstructor(),
);

function ok(bool $pass, string $what): void
{
    echo ($pass ? 'PASS ' : 'FAIL ') . $what . "\n";
    if (! $pass) exit(1);
}

if ($mode === 'setup') {
    $schema = $db->getSchemaBuilder();
    foreach (['suppliers', 'berths', 'hearings', 'matters', 'invoices', 'organisations'] as $t) $schema->dropIfExists($t);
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

if ($mode === 'reads') {
    // The search and unpaginated exchanges (docs/WIRE.md sections 7.4 and
    // 10.1) through the generated SupplierControllerBase and
    // BerthControllerBase: their migrations, the scenario's rows, then each
    // request as Laravel's TrimStrings and ConvertEmptyStringsToNull leave it,
    // answered by index() itself. Prints one JSON line per exchange.
    $schema = $db->getSchemaBuilder();
    foreach (['suppliers', 'berths', 'organisations'] as $t) $schema->dropIfExists($t);
    $schema->create('organisations', function ($t) { $t->id(); $t->string('code')->nullable(); });
    foreach (glob($appDir . '/database/migrations/*_create_{suppliers,berths}_table.php', GLOB_BRACE) as $file) (require $file)->up();
    $wire = getenv('UDO_WIRE_DIR');
    $scenario = json_decode(file_get_contents("$wire/scenario.json"), true);
    $db->table('organisations')->insert($scenario['organisations']);
    $db->table('suppliers')->insert($scenario['suppliers']);
    $db->table('berths')->insert($scenario['berths']);
    // The framework's English pagination lines (lang/en/pagination.php).
    $container->make('translator')->addLines(['pagination.previous' => '&laquo; Previous', 'pagination.next' => 'Next &raquo;'], 'en');
    // The project's tenancy (a global scope its tenant trait would add), for tenant 3.
    App\Models\Supplier::addGlobalScope('tenant', fn ($q) => $q->where('organisation_id', $scenario['tenantId']));
    if (! class_exists(App\Http\Controllers\Controller::class)) {
        eval('namespace App\\Http\\Controllers; abstract class Controller {}');
    }
    $controllers = [
        'suppliers' => new class extends App\Http\Controllers\Generated\SupplierControllerBase {},
        'berths' => new class extends App\Http\Controllers\Generated\BerthControllerBase {},
    ];
    foreach (json_decode(file_get_contents("$wire/exchanges.json"), true) as $x) {
        if (! preg_match('#^/api/(suppliers|berths)\?#', $x['request']['path'], $m)) continue;
        $request = Illuminate\Http\Request::create($scenario['baseUrl'] . $x['request']['path'], 'GET');
        foreach ([new Illuminate\Foundation\Http\Middleware\TrimStrings(), new Illuminate\Foundation\Http\Middleware\ConvertEmptyStringsToNull()] as $middleware) {
            $request = $middleware->handle($request, fn ($r) => $r);
        }
        $container->instance('request', $request);
        Illuminate\Pagination\PaginationState::resolveUsing($container);
        $response = $controllers[$m[1]]->index()->toResponse($request);
        echo json_encode(['name' => $x['name'], 'status' => $response->getStatusCode(), 'body' => json_decode($response->getContent())],
            JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
    }
    exit(0);
}

if ($mode === 'writes') {
    // The exclusive-group exchanges (docs/WIRE.md section 8.7) through the
    // generated BerthRequest's rules and Laravel's validator with its English
    // lines, an update's berth bound from the scenario's rows as route model
    // binding binds it. Prints one JSON line per exchange: 422 with the body a
    // failed FormRequest answers, or "passes".
    $schema = $db->getSchemaBuilder();
    $schema->dropIfExists('berths');
    foreach (glob($appDir . '/database/migrations/*_create_berths_table.php') as $file) (require $file)->up();
    $wire = getenv('UDO_WIRE_DIR');
    $db->table('berths')->insert(json_decode(file_get_contents("$wire/scenario.json"), true)['berths']);
    $lines = getenv('UDO_LARAVEL_VENDOR') . '/laravel/framework/src/Illuminate/Translation/lang';
    $translator = new Illuminate\Translation\Translator(new Illuminate\Translation\FileLoader(new Illuminate\Filesystem\Filesystem(), $lines), 'en');
    $factory = new Illuminate\Validation\Factory($translator, $container);
    foreach (json_decode(file_get_contents("$wire/exchanges.json"), true) as $x) {
        if (! str_starts_with($x['name'], 'exclusive: ')) continue;
        $request = App\Http\Requests\BerthRequest::create($x['request']['path'], $x['request']['method'], $x['request']['body'] ?? []);
        if (preg_match('#^/api/berths/(\d+)$#', $x['request']['path'], $m)) {
            $berth = App\Models\Berth::query()->findOrFail((int) $m[1]);
            $request->setRouteResolver(fn () => new class($berth) {
                public function __construct(private object $berth) {}

                public function parameter(string $name, mixed $default = null): mixed
                {
                    return $name === 'berth' ? $this->berth : $default;
                }
            });
        }
        // Attribute names an app gives in lang/*/validation.php reach the
        // validator as custom attributes, on store and on update alike.
        $attributes = json_decode(getenv('UDO_WRITE_ATTRIBUTES') ?: '[]', true);
        $validator = $factory->make($request->all(), $request->rules(), [], $attributes);
        $answer = ['name' => $x['name'], 'status' => 'passes', 'body' => null];
        if ($validator->fails()) {
            $failure = new Illuminate\Validation\ValidationException($validator);
            $answer = ['name' => $x['name'], 'status' => 422, 'body' => ['message' => $failure->getMessage(), 'errors' => $validator->errors()->messages()]];
        }
        echo json_encode($answer, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
    }
    exit(0);
}

if ($mode === 'scopes') {
    // Named scopes the model does not implement as the index calls them
    // (docs/WIRE.md section 10.2): the generated MooringControllerBase keeps
    // every row, never a 500, and logs each scope once however many requests.
    // Prints the rows each index answers, then the warnings logged.
    $schema = $db->getSchemaBuilder();
    $schema->dropIfExists('moorings');
    foreach (glob($appDir . '/database/migrations/*_create_moorings_table.php') as $file) (require $file)->up();
    $db->table('moorings')->insert([['name' => 'Inner'], ['name' => 'Outer']]);
    $logged = new ArrayObject();
    $container->instance('log', new class($logged) extends Psr\Log\AbstractLogger {
        public function __construct(private ArrayObject $logged) {}

        public function log($level, string|\Stringable $message, array $context = []): void
        {
            $this->logged[] = ['level' => $level, 'message' => (string) $message, 'context' => $context];
        }
    });
    if (! class_exists(App\Http\Controllers\Controller::class)) {
        eval('namespace App\\Http\\Controllers; abstract class Controller {}');
    }
    $controller = new class extends App\Http\Controllers\Generated\MooringControllerBase {};
    $rows = [];
    foreach ([1, 2] as $_) {
        $request = Illuminate\Http\Request::create('/api/moorings', 'GET');
        $container->instance('request', $request);
        $rows[] = count(json_decode($controller->index()->toResponse($request)->getContent(), true)['data']);
    }
    echo json_encode(['rows' => $rows, 'logged' => $logged->getArrayCopy()], JSON_UNESCAPED_SLASHES) . "\n";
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

if ($mode === 'contract') {
    // The model-types contract scenario (docs/specs/model-types.md section
    // 11): the generated migrations (the pivot's too), the hand-written users table, real rows,
    // and every body the generated resources send, one JSON line each.
    $schema = $db->getSchemaBuilder();
    $schema->dropAllTables();
    $schema->create('users', function ($t) {
        $t->id(); $t->string('name'); $t->string('email')->nullable(); $t->timestamp('email_verified_at')->nullable();
        $t->string('password'); $t->timestamp('last_seen_at')->nullable(); $t->timestamps();
    });
    $migrations = glob($appDir . '/database/migrations/*.php');
    sort($migrations);
    // The generated migrations, the project_tag pivot's included.
    foreach ($migrations as $file) (require $file)->up();

    $ada = new App\Models\User();
    $ada->forceFill(['name' => 'Ada Example', 'email' => 'ada@example.test', 'email_verified_at' => '2026-01-02 03:04:05',
        'password' => 'x', 'last_seen_at' => '2026-02-03 04:05:06'])->save();
    $grace = new App\Models\User();
    $grace->forceFill(['name' => 'Grace Example', 'email' => null, 'password' => 'y'])->save();
    $acme = App\Models\Company::create(['code' => 'acme', 'name' => 'Acme Ltd', 'founded_on' => '1999-04-01']);
    $survey = App\Models\Tag::create(['name' => 'survey', 'colour' => 'green']);
    $urgent = App\Models\Tag::create(['name' => 'urgent', 'colour' => null]);
    $project = App\Models\Project::create([
        'company_id' => $acme->id, 'owner_id' => $ada->id, 'reviewed_by' => null, 'name' => 'Bridge survey',
        'status' => 'live', 'starts_on' => '2026-03-01', 'due_at' => null, 'budget' => '1200.5',
        'settings' => ['layers' => ['empty' => new stdClass()], 'zoom' => 3], 'access_token' => str_repeat('a', 64),
        'internal_note' => 'Only the server reads this.',
    ]);
    // The pivot columns the Project UDO declares; withTimestamps() stamps the rows.
    $project->tags()->attach([
        $survey->id => ['role' => 'lead', 'added_on' => '2026-03-01', 'pinned' => true],
        $urgent->id => ['role' => 'member', 'added_on' => '2026-03-02', 'pinned' => false],
    ]);

    $user = fn (?App\Models\User $u, string $path) => tap(Illuminate\Http\Request::create($path), fn ($r) => $r->setUserResolver(fn () => $u));
    $wire = function ($resource, Illuminate\Http\Request $request): mixed {
        return json_decode($resource->toResponse($request)->getContent())->data;
    };
    // The relations the generated controllers load, read from them, so a
    // renamed relation is loaded under the name the controller uses.
    $loads = function (string $resource): array {
        global $appDir;
        $code = file_get_contents("$appDir/app/Http/Controllers/Generated/{$resource}ControllerBase.php");
        // One entry a line once any loads through udoOwnRelated (`'tags' => fn ...`).
        preg_match('/->load\(\[(.*?)\]\);/s', $code, $m);
        preg_match_all("/'([^']+)'/", $m[1] ?? '', $names);

        return $names[1];
    };
    $emit = function (string $label, string $resource, string $form, mixed $json, array $loads = []): void {
        echo json_encode(['label' => $label, 'resource' => $resource, 'form' => $form, 'loads' => $loads, 'json' => $json],
            JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION) . "\n";
    };

    // show, by its reference
    $ref = $project->fresh()->reference;
    $shown = App\Models\Project::query()->where('reference', $ref)->firstOrFail();
    $shown->load($loads('Project'));
    $emit("GET /api/projects/$ref", 'Project', 'model', $wire(new App\Http\Resources\ProjectResource($shown), $user($ada, "/api/projects/$ref")), $loads('Project'));

    // index, page 1, as the generated controller builds it
    $page = App\Models\Project::query()->with($loads('Project'))->paginate(25);
    foreach ($wire(App\Http\Resources\ProjectResource::collection($page), $user($grace, '/api/projects')) as $i => $row) {
        $emit("GET /api/projects row $i", 'Project', 'model', $row, $loads('Project'));
    }

    // store: created, re-read, no relations
    $stored = App\Models\Project::create([
        'company_id' => $acme->id, 'owner_id' => $grace->id, 'name' => 'Quay repairs', 'starts_on' => '2026-04-15',
        'due_at' => '2026-06-30 17:00:00', 'budget' => null, 'settings' => null, 'access_token' => str_repeat('b', 64),
    ]);
    $stored->refresh();
    $emit('POST /api/projects', 'Project', 'model', $wire(new App\Http\Resources\ProjectResource($stored), $user($grace, '/api/projects')));

    // the company, by its code, with its projects
    $company = App\Models\Company::query()->where('code', 'acme')->firstOrFail();
    $company->load($loads('Company'));
    $emit('GET /api/companies/acme', 'Company', 'model', $wire(new App\Http\Resources\CompanyResource($company), $user($ada, '/api/companies/acme')), $loads('Company'));

    // the app's own user endpoint, and the rows' own toArray() (the related form)
    foreach ([$ada, $grace] as $u) {
        $emit("GET /api/me as {$u->name} (hand-written)", 'User', 'model', $wire(new App\Http\Resources\UserResource($u->fresh()), $user($u, '/api/me')));
        $emit("User {$u->name} toArray()", 'User', 'related', json_decode(json_encode($u->fresh()->toArray())));
    }
    $emit("Project $ref toArray()", 'Project', 'related', json_decode(json_encode($shown->fresh()->toArray())));
    exit(0);
}

if ($mode === 'encoders') {
    // The base's rebuild() on its own: what a careless hook would hand it.
    $rebuild = Closure::bind(fn (mixed $v, array $spec, string $path) => static::rebuild($v, $spec, $path), null, App\Http\Resources\Generated\ProjectResourceBase::class);
    $watchers = ['list', false, ['object', false, ['id' => ['int', false], 'name' => ['string', false], 'since_on' => ['day', false]]]];
    $day = new DateTimeImmutable('2026-02-01 00:00', new DateTimeZone('Australia/Sydney'));
    $out = $rebuild(new ArrayIterator([(object) ['since_on' => $day, 'name' => 'n', 'id' => 1, 'extra' => true]]), $watchers, 'watchers');
    ok($out === [['id' => 1, 'name' => 'n', 'since_on' => '2026-02-01']], 'a Traversable of objects is rebuilt in declared key order, days bare, undeclared keys dropped: ' . json_encode($out));
    $nullable = ['list', false, ['object', false, ['id' => ['int', false], 'note' => ['string', true]]]];
    $out = $rebuild([collect(['id' => 2, 'note' => null])], $nullable, 'watchers');
    ok($out === [['id' => 2, 'note' => null]], 'a Collection with a null the UDO allows is rebuilt, the null kept: ' . json_encode($out));
    foreach ([
        'a missing declared key' => [[['id' => 1, 'name' => 'n']], 'watchers[0].since_on is missing'],
        'a null the UDO does not allow' => [[['id' => 1, 'name' => null, 'since_on' => $day]], 'watchers[0].name is null'],
        'a list that is not one' => ['nope', 'watchers must be a list'],
        'a missing key of an ArrayAccess' => [[new ArrayObject(['id' => 1, 'name' => 'n'])], 'watchers[0].since_on is missing'],
        'a missing key of a Collection' => [[collect(['id' => 1, 'name' => 'n'])], 'watchers[0].since_on is missing'],
        'an integer sent as a string' => [[['id' => '1', 'name' => 'n', 'since_on' => $day]], 'watchers[0].id must be an integer'],
    ] as $what => [$value, $message]) {
        try {
            $rebuild($value, $watchers, 'watchers');
            ok(false, "$what is refused");
        } catch (LogicException $e) {
            ok(str_contains($e->getMessage(), $message), "$what is refused: " . $e->getMessage());
        }
    }
    exit(0);
}

if ($mode === 'unfinished') {
    // An extension missing a hook: PHP refuses to load it (a fatal error, so
    // the test expects this process to fail).
    eval('class UnfinishedProjectResource extends App\Http\Resources\Generated\ProjectResourceBase {
        protected function fieldCanEdit(Illuminate\Http\Request $request): bool { return true; }
    }');
    echo "loaded\n";
    exit(0);
}
