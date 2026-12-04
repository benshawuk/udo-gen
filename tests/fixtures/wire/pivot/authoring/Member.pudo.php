<?php

// The Member of the pivot-write wire fixture (../Member.udo.json), in PUDO.

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Relations;
use Pudo\Resource;

class Member extends Resource
{
    protected string|false|array|null $tenant = false;

    protected ?string $routeKey = 'reference';

    protected ?array $reference = ['prefix' => 'mem'];

    public function fields(Blueprint $table): void
    {
        $table->string('reference')->format('reference')->unique()->max(40);
        $table->string('name')->required()->max(100);
    }

    public function relationships(Relations $relations): void
    {
        $relations->belongsToMany('follows', 'Member')
            ->pivot('member_follows')
            ->pivotKeys('follower_id', 'followed_id')
            ->pivotColumns(function (Blueprint $t) {
                $t->boolean('muted')->default(false);
            })
            ->syncVia('endpoint');
    }

    public function controller(): Controller
    {
        return Controller::auto()->eagerLoad('follows');
    }
}
