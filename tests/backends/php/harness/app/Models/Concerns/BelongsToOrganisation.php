<?php

namespace App\Models\Concerns;

use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;

/**
 * The harness's tenancy (docs/WIRE.md section 9.1): every query of a
 * tenant-scoped model sees the current organisation's rows only, and a new
 * row belongs to it. The current organisation is the scenario's, 3.
 */
trait BelongsToOrganisation
{
    public static function bootBelongsToOrganisation(): void
    {
        static::addGlobalScope('organisation', function (Builder $query): void {
            $query->where($query->qualifyColumn('organisation_id'), 3);
        });
        static::creating(function (Model $model): void {
            $model->setAttribute('organisation_id', 3);
        });
    }
}
