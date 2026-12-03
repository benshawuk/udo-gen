<?php

declare(strict_types=1);

namespace App\Models;

use App\Models\Generated\ProjectBase;
use Illuminate\Database\Eloquent\Casts\Attribute;
use Illuminate\Support\Carbon;

/**
 * The Project model extension as a developer would finish it: the
 * accessors the UDO's appends name. renews_on hands back a plain Carbon at
 * local midnight and estimate a float, as a careless accessor would; the
 * generated code must still send a bare day and decimal text.
 */
class Project extends ProjectBase
{
    protected function displayName(): Attribute
    {
        return Attribute::get(fn (): string => $this->name . ' (' . strtoupper((string) $this->reference) . ')');
    }

    protected function renewsOn(): Attribute
    {
        return Attribute::get(fn (): Carbon => Carbon::parse($this->starts_on->format('Y-m-d'))->addYear());
    }

    /** An old-style accessor, so both kinds go through the generated encoding. */
    public function getEstimateAttribute(): ?float
    {
        return $this->budget === null ? null : (float) $this->budget * 1.25;
    }
}
