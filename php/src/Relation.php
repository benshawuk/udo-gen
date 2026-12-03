<?php

namespace Pudo;

/** Fluent builder for one declared relationship. Created via Relations methods. */
class Relation
{
    private ?string $foreignKey = null;
    private ?string $localKey = null;
    private ?string $pivot = null;
    /** @var array<string, array>|null */
    private ?array $pivotColumns = null;
    private ?bool $pivotTimestamps = null;
    private ?bool $pivotMigration = null;
    private ?string $morphName = null;
    /** @var list<string>|null */
    private ?array $models = null;

    public function __construct(
        private string $type,
        private string $model,
    ) {
    }

    /** FK column name override. Defaults to Laravel convention. */
    public function foreignKey(string $column): static
    {
        $this->foreignKey = $column;
        return $this;
    }

    /** Local key override. Defaults to 'id'. */
    public function localKey(string $column): static
    {
        $this->localKey = $column;
        return $this;
    }

    /** For belongsToMany: pivot table name. */
    public function pivot(string $table): static
    {
        $this->pivot = $table;
        return $this;
    }

    /**
     * For belongsToMany: the pivot's own columns beyond its two keys, declared
     * on a Blueprint as fields are: $t->enum('role', ['lead', 'member']).
     */
    public function pivotColumns(callable $declare): static
    {
        $table = new Blueprint();
        $declare($table);
        if ($table->indexesToArray() !== []) {
            throw new \LogicException('Pivot columns cannot declare composite indexes.');
        }
        $columns = $table->fieldsToArray();
        $this->pivotColumns = $columns === [] ? null : $columns;
        return $this;
    }

    /** For belongsToMany: the pivot rows have created_at and updated_at, set on attach. */
    public function pivotTimestamps(bool $timestamps = true): static
    {
        $this->pivotTimestamps = $timestamps;
        return $this;
    }

    /** For belongsToMany: the pivot table is created elsewhere, so udo gen writes no migration for it. */
    public function pivotOwnedElsewhere(): static
    {
        $this->pivotMigration = false;
        return $this;
    }

    /**
     * For belongsToMany: udo gen writes the pivot's create migration even in an
     * app whose migrations have moved on past both of its tables (an existing
     * app, where the table might already exist; see docs/SPEC.md 3.3).
     */
    public function pivotMigration(): static
    {
        $this->pivotMigration = true;
        return $this;
    }

    /** For morphMany/morphTo: the morph name, e.g. 'commentable'. */
    public function morphName(string $name): static
    {
        $this->morphName = $name;
        return $this;
    }

    /** For morphTo: every model that can be the parent, for the frontend type. */
    public function models(string ...$models): static
    {
        $this->models = array_values($models);
        return $this;
    }

    public function toArray(): array
    {
        $out = ['type' => $this->type, 'model' => $this->model];
        if ($this->foreignKey !== null) $out['foreignKey'] = $this->foreignKey;
        if ($this->localKey !== null) $out['localKey'] = $this->localKey;
        if ($this->pivotColumns !== null || $this->pivotTimestamps !== null || $this->pivotMigration !== null) {
            // The object form, as soon as the pivot declares more than its table.
            $pivot = [];
            if ($this->pivot !== null) $pivot['table'] = $this->pivot;
            if ($this->pivotColumns !== null) $pivot['columns'] = $this->pivotColumns;
            if ($this->pivotTimestamps !== null) $pivot['timestamps'] = $this->pivotTimestamps;
            if ($this->pivotMigration !== null) $pivot['migration'] = $this->pivotMigration;
            $out['pivot'] = $pivot;
        } elseif ($this->pivot !== null) {
            $out['pivot'] = $this->pivot;
        }
        if ($this->morphName !== null) $out['morphName'] = $this->morphName;
        if ($this->models !== null) $out['models'] = $this->models;
        return $out;
    }
}
