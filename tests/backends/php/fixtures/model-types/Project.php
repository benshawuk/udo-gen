<?php

declare(strict_types=1);

namespace App\Models;

use App\Models\Generated\ProjectBase;
use Illuminate\Database\Eloquent\Casts\Attribute;

/**
 * The Project model extension as a developer would finish it: the
 * display_name accessor the UDO's appends names.
 */
class Project extends ProjectBase
{
    protected function displayName(): Attribute
    {
        return Attribute::get(fn (): string => $this->name . ' (' . strtoupper((string) $this->reference) . ')');
    }
}
