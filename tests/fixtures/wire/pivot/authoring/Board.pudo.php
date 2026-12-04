<?php

// The Board of the pivot-write wire fixture (../Board.udo.json), in PUDO.

use Pudo\Blueprint;
use Pudo\Controller;
use Pudo\Relations;
use Pudo\Resource;

class Board extends Resource
{
    protected ?string $routeKey = 'reference';

    public function fields(Blueprint $table): void
    {
        $table->foreignId('organisation_id')->required()->references('organisations.id')->belongsTo(false);
        $table->string('reference')->format('reference')->unique()->max(40);
        $table->string('name')->required()->max(100);
    }

    public function relationships(Relations $relations): void
    {
        $relations->belongsToMany('labels', 'Label')
            ->pivot('board_label')
            ->pivotColumns(function (Blueprint $t) {
                $t->unsignedInteger('position')->required()->max(99);
                $t->string('note')->nullable()->max(20);
                $t->date('pinned_on')->nullable();
            })
            ->pivotTimestamps()
            ->syncVia('payload', 'endpoint');
        $relations->belongsToMany('authors', 'Author')
            ->pivot('board_author')
            ->syncVia('payload');
        $relations->belongsToMany('notes', 'Note')
            ->pivot('board_note')
            ->syncVia('payload', 'endpoint');
    }

    public function controller(): Controller
    {
        return Controller::auto()->eagerLoad('labels', 'authors', 'notes');
    }
}
