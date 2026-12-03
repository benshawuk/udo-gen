<?php

// The type-only User of the model-types corpus (../User.udo.json), in PUDO.

use Pudo\Blueprint;
use Pudo\Resource;

class User extends Resource
{
    protected bool $typeOnly = true;

    protected array $appends = ['avatar_url' => ['type' => 'string', 'nullable' => true]];

    protected array $resourceFields = [
        'is_admin' => 'boolean',
        'roles' => ['type' => 'list', 'of' => 'string'],
        'plan' => ['type' => 'string', 'values' => ['free', 'team'], 'nullable' => true],
    ];

    public function fields(Blueprint $table): void
    {
        $table->string('name');
        $table->string('email')->nullable();
        $table->timestamp('email_verified_at')->nullable();
        $table->string('password')->hidden();
        $table->timestamp('last_seen_at')->nullable()->inResource(false);
    }
}
