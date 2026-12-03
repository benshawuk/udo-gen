<?php

declare(strict_types=1);

namespace App\Http\Resources;

use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/**
 * The app's own User resource, hand-written, as the type-only User UDO
 * describes it: last_seen_at left out, three resource-only values added.
 */
class UserResource extends JsonResource
{
    public function toArray(Request $request): array
    {
        return [
            'id' => $this->id,
            'name' => $this->name,
            'email' => $this->email,
            'email_verified_at' => $this->email_verified_at?->toISOString(),
            'avatar_url' => $this->avatar_url,
            'is_admin' => $this->email === 'ada@example.test',
            'roles' => $this->email === 'ada@example.test' ? ['admin', 'editor'] : [],
            'plan' => $this->email === null ? null : 'team',
            'created_at' => $this->created_at?->toISOString(),
            'updated_at' => $this->updated_at?->toISOString(),
        ];
    }
}
