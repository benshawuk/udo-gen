<?php

// The Author of the pivot-write wire fixture (../Author.udo.json), in PUDO.

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Relations;
use Pudo\Resource;

class Author extends Resource
{
    protected string|false|array|null $tenant = false;

    protected ?string $routeKey = 'reference';

    protected ?array $reference = ['prefix' => 'aut'];

    public function fields(Blueprint $table): void
    {
        $table->string('reference')->format('reference')->unique()->max(40);
        $table->string('name')->required()->max(100);
    }

    public function relationships(Relations $relations): void
    {
        $relations->belongsToMany('follows', 'Author')
            ->pivot('author_follows')
            ->pivotKeys('follower_id', 'followed_id')
            ->pivotColumns(function (Blueprint $t) {
                $t->boolean('muted')->default(false);
            })
            ->syncVia('endpoint');
        $relations->belongsToMany('notes', 'Note')
            ->pivot('author_note')
            ->syncVia('endpoint');
    }

    public function controller(): Controller
    {
        return Controller::auto()->eagerLoad('follows');
    }
}
