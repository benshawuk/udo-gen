<?php

declare(strict_types=1);

namespace App\Models;

use Illuminate\Database\Eloquent\Casts\Attribute;
use Illuminate\Database\Eloquent\Model;

/**
 * The hand-written User the model-types contract scenario uses: a model
 * udo-gen does not own, described to it by the type-only User UDO.
 */
class User extends Model
{
    protected $table = 'users';

    protected $hidden = ['password'];

    protected $appends = ['avatar_url'];

    protected $casts = [
        'email_verified_at' => 'datetime',
        'last_seen_at' => 'datetime',
    ];

    protected function avatarUrl(): Attribute
    {
        return Attribute::get(fn (): ?string => $this->email === null
            ? null
            : 'https://avatars.example.test/' . md5(strtolower($this->email)));
    }
}
