<?php

namespace Pudo;

/**
 * Fluent config for the generated controller. Return one of these from
 * Resource::controller() to unlock the "auto" knobs:
 *
 *   return Controller::auto()
 *       ->eagerLoad('author', 'tags')
 *       ->search('title', 'body')
 *       ->defaultSort('-published_at')
 *       ->pageSize(25);
 */
class Controller
{
    private array $eagerLoad = [];
    private array $scopes = [];
    private array $search = [];
    private ?string $defaultSort = null;
    private ?int $pageSize = null;
    private ?string $ownedBy = null;
    private bool $paginate = true;

    public static function auto(): static
    {
        return new static();
    }

    /** Relations passed to ->with([...]) on index() and show(). */
    public function eagerLoad(string ...$relations): static
    {
        $this->eagerLoad = array_merge($this->eagerLoad, $relations);
        return $this;
    }

    /** Named scopes the index always applies, each a local scope you write (docs/WIRE.md 10.2). */
    public function scopes(string ...$scopes): static
    {
        $this->scopes = array_merge($this->scopes, $scopes);
        return $this;
    }

    /** Text columns index() searches with ?q=, ignoring case. */
    public function search(string ...$columns): static
    {
        $this->search = array_merge($this->search, $columns);
        return $this;
    }

    /** Default sort column; leading '-' means descending. */
    public function defaultSort(string $sort): static
    {
        $this->defaultSort = $sort;
        return $this;
    }

    /** paginate(N) on index(). */
    public function pageSize(int $size): static
    {
        if (! $this->paginate) {
            throw new \LogicException('unpaginated() returns the whole collection, so it takes no pageSize().');
        }
        $this->pageSize = $size;
        return $this;
    }

    /**
     * index() returns the whole collection as {"data": [...]}, with no links
     * or meta. For collections bounded by the product (a team's boards),
     * never ones that grow with time (messages).
     */
    public function unpaginated(): static
    {
        if ($this->pageSize !== null) {
            throw new \LogicException('unpaginated() returns the whole collection, so it takes no pageSize().');
        }
        $this->paginate = false;
        return $this;
    }

    /**
     * Per-user ownership: the FK column that ties a row to auth()->id().
     * index() is scoped to the owner, store() forces the column server-side
     * (and drops it from the FormRequest), and show/update/destroy return
     * 404 for rows the caller does not own.
     */
    public function ownedBy(string $column = 'user_id'): static
    {
        $this->ownedBy = $column;
        return $this;
    }

    public function toArray(): array
    {
        $out = ['mode' => 'auto'];
        if ($this->eagerLoad !== []) $out['eagerLoad'] = $this->eagerLoad;
        if ($this->scopes !== []) $out['scopes'] = $this->scopes;
        if ($this->search !== []) $out['search'] = $this->search;
        if ($this->defaultSort !== null) $out['defaultSort'] = $this->defaultSort;
        if ($this->pageSize !== null) $out['pageSize'] = $this->pageSize;
        if ($this->ownedBy !== null) $out['ownedBy'] = $this->ownedBy;
        if (! $this->paginate) $out['paginate'] = false;
        return $out;
    }
}
