<?php

// The Project of the model-types corpus (../Project.udo.json), in PUDO.

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Relations;
use Pudo\Resource;

class Project extends Resource
{
    protected bool $softDeletes = true;

    protected string|false|array|null $tenant = false;

    protected ?string $routeKey = 'reference';

    protected ?array $reference = ['prefix' => 'prj'];

    protected array $appends = [
        'display_name' => 'string',
        'renews_on' => 'date',
        'estimate' => ['type' => 'decimal', 'nullable' => true],
    ];

    protected array $resourceFields = [
        'can_edit' => 'boolean',
        'next_review_on' => ['type' => 'date', 'nullable' => true],
        'watchers' => ['type' => 'list', 'of' => ['type' => 'object', 'fields' => [
            'id' => 'integer',
            'name' => 'string',
            'since_on' => 'date',
        ]]],
    ];

    public function fields(Blueprint $table): void
    {
        $table->string('reference')->format('reference')->unique();
        $table->foreignId('company_id')->required()->references('companies.id')->cascadeOnDelete();
        $table->foreignId('owner_id')->required()->references('users.id');
        $table->foreignId('reviewed_by')->nullable()->references('users.id')->nullOnDelete()
            ->belongsTo('reviewer');
        $table->string('name')->required()->max(200);
        $table->enum('status', ['draft', 'live', 'closed'])->required()->default('draft');
        $table->date('starts_on')->required();
        $table->dateTime('due_at')->nullable();
        $table->decimal('budget', 12, 2)->nullable();
        $table->json('settings')->nullable();
        $table->string('access_token', 64)->hidden();
        $table->text('internal_note')->nullable()->inResource(false);
    }

    public function relationships(Relations $relations): void
    {
        $relations->belongsToMany('tags', 'Tag')
            ->pivot('project_tag')
            ->pivotColumns(function (Blueprint $t) {
                $t->enum('role', ['lead', 'member'])->default('member');
                $t->date('added_on');
                $t->boolean('pinned')->default(false);
            })
            ->pivotTimestamps();
        $relations->morphMany('notes', 'Note', 'notable');
    }

    public function controller(): Controller
    {
        return Controller::auto()->eagerLoad('company', 'owner', 'reviewer', 'tags');
    }
}
