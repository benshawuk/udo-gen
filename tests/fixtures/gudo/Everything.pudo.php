<?php

// PUDO twin of Everything.gudo.go: an independent implementation of the same
// maximal resource. Everything.expected.json is what both must produce.

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Relations;
use Pudo\Resource;
use Pudo\Views;

class Everything extends Resource
{
    protected ?string $table = 'everythings';
    protected bool $timestamps = false;
    protected bool $softDeletes = true;
    protected string $transformer = 'custom';
    protected string $request = 'custom';
    protected string|false $factory = false;
    protected string|false|array|null $tenant = 'owner_id';
    protected string $writes = 'readonly';
    protected ?string $routeKey = 'code';
    protected ?array $reference = ['prefix' => 'evr'];
    protected ?array $nav = ['section' => 'Admin', 'icon' => 'boxes', 'order' => 5];
    protected array $appends = [
        'is_ready' => 'boolean',
        'display_name' => ['type' => 'string', 'nullable' => true],
        'tier' => ['type' => 'string', 'values' => ['a', 'b'], 'inResource' => false],
    ];
    protected array $resourceFields = [
        'can_edit' => 'boolean',
        'scores' => ['type' => 'list', 'of' => ['type' => 'object', 'fields' => [
            'label' => 'string',
            'value' => ['type' => 'decimal', 'nullable' => true],
        ]], 'nullable' => true],
        'grade' => ['type' => 'integer', 'values' => [1, 2]],
    ];

    public function fields(Blueprint $table): void
    {
        $table->string('title')->required()->min(2)->max(120)->label('x.fields.title')
            ->widget('textarea')->help('x.help')->placeholder('x.ph')->displayFormat('currency:USD')
            ->rules(backend: ['unique:everythings,title'], frontend: ['startsWith:a'])
            ->skipRules(backend: ['min'], frontend: ['max']);
        $table->string('code', 8)->format('reference')->unique()->index()->default('none')->renamedFrom('old_code');
        $table->string('slug_thing')->format('slug')->nullable()->inResource(false);
        $table->string('alt_slug')->nullable();
        $table->string('secret')->hidden()->cast('encrypted');
        $table->enum('status', ['draft', 'live']);
        $table->integer('level')->values([1, 2, 3])->default(null);
        $table->double('ratio')->min(0.5)->max(99.75)->default(1.25);
        $table->boolean('active')->default(false);
        $table->decimal('price', 10, 2);
        $table->foreignId('owner_id')->references('users.id')->cascadeOnDelete()->displayField('name')->belongsTo('holder');

        $table->unique(['title', 'code'], 'everything_title_code');
        $table->exclusive(['slug_thing', 'alt_slug'], required: true);
        $table->index(['status', 'level']);
    }

    public function relationships(Relations $relations): void
    {
        $relations->hasOne('profile', 'Profile');
        $relations->hasMany('items', 'Item')->foreignKey('everything_id')->localKey('id');
        $relations->belongsToMany('tags', 'Tag')->pivot('everything_tag');
        $relations->morphMany('comments', 'Comment', 'commentable');
        $relations->morphTo('subject', 'Everything', morphName: 'subjectable')->models('Everything', 'Item');
    }

    public function views(Views $views): void
    {
        $views->form(fields: ['title', 'code'], layout: 'two-column');
        $views->table(
            columns: ['title', ['field' => 'status', 'label' => 'x.status', 'sortable' => true, 'align' => 'right', 'badge' => true, 'format' => 'badge']],
            search: ['title'],
            defaultSort: '-title',
            pageSize: 10,
        );
        $views->card(title: 'title', subtitle: 'owner.name', body: ['code']);
    }

    public function controller(): string|Controller
    {
        return Controller::auto()->eagerLoad('owner')->scopes('live')->search('title')
            ->defaultSort('-title')->pageSize(10)->ownedBy('owner_id');
    }
}
