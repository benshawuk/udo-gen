<?php

declare(strict_types=1);

namespace App\Http\Resources;

use App\Http\Resources\Generated\ProjectResourceBase;
use App\Models\User;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;

/**
 * The scaffolded Project resource extension with its hooks written, as a
 * developer would: values that read the signed-in user and other rows.
 */
class ProjectResource extends ProjectResourceBase
{
    protected function fieldCanEdit(Request $request): bool
    {
        return $request->user()?->id === $this->owner_id;
    }

    protected function fieldNextReviewOn(Request $request): ?\DateTimeInterface
    {
        // A live project is reviewed a month after it starts; others are not.
        return $this->status === 'live' ? Carbon::parse($this->starts_on)->addMonth() : null;
    }

    protected function fieldWatchers(Request $request): array
    {
        if ($this->status !== 'live') {
            return [];
        }

        // Every user watches, since the first of the month
        // before the start. The extra keys are not declared, so the base
        // drops them.
        return User::query()->orderBy('id')->get()
            ->map(fn (User $user): array => [
                'name' => $user->name,
                'id' => $user->id,
                'since_on' => Carbon::parse($this->starts_on)->subMonth()->startOfMonth(),
                'email' => $user->email,
            ])
            ->all();
    }
}
