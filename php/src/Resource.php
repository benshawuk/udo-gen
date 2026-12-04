<?php

namespace Pudo;

/**
 * Base class for a PUDO definition - the PHP authoring format for a UDO.
 *
 * A PUDO file declares the same facts as a .udo.json file, but as a Laravel
 * style class. It serializes to the identical UDO v1 document, so every
 * adapter downstream is shared between the two formats.
 *
 *   class Product extends Resource
 *   {
 *       protected bool $softDeletes = true;
 *
 *       public function fields(Blueprint $table): void
 *       {
 *           $table->string('title')->required()->max(255);
 *           $table->decimal('price', 10, 2)->required()->min(0);
 *       }
 *   }
 *
 * Facts only, never logic: if a definition needs an if, a loop, or a function
 * call, it belongs in the generated PHP/TS extension files instead.
 */
abstract class Resource
{
    /** PascalCase resource name. Defaults to the class short name. */
    protected ?string $resource = null;

    /**
     * A type-only description: a model udo-gen does not generate (a framework
     * package or the app owns its table, model and endpoints). It yields the
     * frontend types and nothing else, so controller, transformer, request,
     * factory, writes, routeKey, reference, tenant, indexes, views and nav
     * stay at their defaults.
     */
    protected bool $typeOnly = false;

    /** DB table name. Defaults to snake_case plural of the resource. */
    protected ?string $table = null;

    /** created_at / updated_at columns. */
    protected bool $timestamps = true;

    /** deleted_at column + SoftDeletes trait. */
    protected bool $softDeletes = false;

    /** 'auto' generates the API Resource; 'custom' means you write it. */
    protected string $transformer = 'auto';

    /** 'auto' generates the FormRequest; 'custom' means you write it. */
    protected string $request = 'auto';

    /** 'auto' emits a factory; false skips it. */
    protected string|false $factory = 'auto';

    /**
     * Tenant key: the column tying every row to its tenant.
     *
     * null  - inherit the project's tenant.key (udo/config.json), which applies
     *         whenever this resource declares a field of that name.
     * 'x'   - this resource is tenant-scoped by column x.
     * false - this resource is not tenant-scoped, whatever the project says.
     * array - ['key' => 'x', 'parentValidation' => false]: name the key and/or
     *         override the project's tenant.parentValidation here.
     */
    protected string|false|array|null $tenant = null;

    /**
     * Which write endpoints the generated resource offers:
     * 'open' (full CRUD), 'readonly' (index/show), or 'custom' (index/show,
     * with every write written by hand in the extension controller).
     */
    protected string $writes = 'open';

    /**
     * The field member URLs address a row by instead of its numeric id, e.g.
     * 'reference'. It must be a unique, non-nullable string field, and is
     * immutable after create. With ->format('reference') on that field the
     * server issues it on store: {tenant code or prefix}-{year}-{NNNN}.
     * null keeps addressing rows by id.
     */
    protected ?string $routeKey = null;

    /**
     * Issued-reference settings for a resource that is not tenant-scoped:
     * ['prefix' => 'inv'] gives inv-2026-0001.
     */
    protected ?array $reference = null;

    /** Sidebar hint: ['section' => ..., 'icon' => ..., 'order' => ...]. */
    protected ?array $nav = null;

    /**
     * Computed accessors appended to serialization (Laravel $appends). The
     * accessor bodies live in your model extension; declare the read-only type
     * here so it flows to the API Resource and the frontend Shape.
     *
     * String shorthand for the type, or an array for nullable, an enum
     * ('values') or one the resource leaves out ('inResource' => false):
     *
     *   protected array $appends = [
     *       'has_password' => 'boolean',
     *       'display_name' => ['type' => 'string', 'nullable' => true],
     *   ];
     */
    protected array $appends = [];

    /**
     * Values the API resource adds that are neither columns nor accessors, in
     * the order it sends them. A value is a type string, or an array in
     * canonical form whose 'of' (a list) and 'fields' (an object) entries may
     * themselves be type strings:
     *
     *   protected array $resourceFields = [
     *       'can_edit' => 'boolean',
     *       'roles' => ['type' => 'list', 'of' => 'string'],
     *       'plan' => ['type' => 'string', 'values' => ['free', 'team'], 'nullable' => true],
     *   ];
     */
    protected array $resourceFields = [];

    /** Declare every column, plus composite indexes. */
    abstract public function fields(Blueprint $table): void;

    /** Relationships not implied by a foreignId field. belongsTo is inferred. */
    public function relationships(Relations $relations): void
    {
    }

    /** Optional form/table/card overrides. */
    public function views(Views $views): void
    {
    }

    /**
     * 'auto' (the generated controller and routes) or 'custom' (nothing is
     * routed or generated server side; you write it). The one-line form of
     * controller(); a controller() method in the subclass wins over it.
     */
    protected string $controller = 'auto';

    /** 'auto' (stock CRUD), 'custom' (you write it), or Controller::auto()->... */
    public function controller(): string|Controller
    {
        return $this->controller;
    }

    /** Assemble the canonical UDO v1 document. */
    final public function toDocument(): array
    {
        $blueprint = new Blueprint();
        $this->fields($blueprint);

        $relations = new Relations();
        $this->relationships($relations);

        $views = new Views();
        $this->views($views);

        $doc = [
            'udoVersion' => 1,
            'resource' => $this->resourceName(),
        ];

        if ($this->typeOnly) $doc['typeOnly'] = true;

        if ($this->table !== null) $doc['table'] = $this->table;
        if (!$this->timestamps) $doc['timestamps'] = false;
        if ($this->softDeletes) $doc['softDeletes'] = true;

        if ($this->controller !== 'auto' && $this->controller !== 'custom') {
            throw new \LogicException(
                "protected string \$controller must be 'auto' or 'custom', not '{$this->controller}'; use controller() for Controller::auto() knobs.",
            );
        }
        $controller = $this->controller();
        if ($controller instanceof Controller) {
            $doc['controller'] = $controller->toArray();
        } elseif ($controller !== 'auto') {
            $doc['controller'] = $controller;
        }

        if ($this->transformer !== 'auto') $doc['transformer'] = $this->transformer;
        if ($this->request !== 'auto') $doc['request'] = $this->request;
        if ($this->factory !== 'auto') $doc['factory'] = false;
        if ($this->tenant !== null) $doc['tenant'] = $this->tenant;
        if ($this->writes !== 'open') $doc['writes'] = $this->writes;
        if ($this->routeKey !== null) $doc['routeKey'] = $this->routeKey;
        if ($this->reference !== null) $doc['reference'] = $this->reference;
        if ($this->nav !== null) $doc['nav'] = $this->nav;

        $fields = $blueprint->fieldsToArray();
        if ($fields === []) {
            throw new \LogicException($this->resourceName() . ' declares no fields.');
        }
        $doc['fields'] = $fields;

        $rels = $relations->toArray();
        if ($rels !== []) $doc['relationships'] = $rels;

        if ($this->appends !== []) {
            $appends = [];
            foreach ($this->appends as $name => $spec) {
                if (is_string($spec)) {
                    $appends[$name] = ['type' => $spec];
                } elseif (is_array($spec)) {
                    $appends[$name] = $spec;
                } else {
                    throw new \LogicException(
                        "Append '{$name}' must be a type string or ['type' => ..., 'nullable' => ...] array.",
                    );
                }
            }
            $doc['appends'] = $appends;
        }

        if ($this->resourceFields !== []) {
            $resourceFields = [];
            foreach ($this->resourceFields as $name => $spec) {
                $resourceFields[$name] = self::value($spec, "Resource field '{$name}'");
            }
            $doc['resourceFields'] = $resourceFields;
        }

        $indexes = $blueprint->indexesToArray();
        if ($indexes !== []) $doc['indexes'] = $indexes;

        $exclusive = $blueprint->exclusiveToArray();
        if ($exclusive !== []) $doc['exclusive'] = $exclusive;

        $viewArr = $views->toArray();
        if ($viewArr !== []) $doc['views'] = $viewArr;

        return $doc;
    }

    final public function toJson(): string
    {
        return json_encode(
            $this->toDocument(),
            JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR,
        );
    }

    /**
     * A value type in canonical form: a type string becomes ['type' => ...],
     * and the 'of' and 'fields' entries of a list or object are normalised
     * in turn, at any depth.
     */
    private static function value(mixed $spec, string $where): array
    {
        if (is_string($spec)) {
            return ['type' => $spec];
        }
        if (!is_array($spec) || !isset($spec['type']) || !is_string($spec['type'])) {
            throw new \LogicException(
                "{$where} must be a type string or an array with a 'type', e.g. ['type' => 'list', 'of' => 'string'].",
            );
        }
        if ($spec['type'] === 'list') {
            if (!array_key_exists('of', $spec)) {
                throw new \LogicException("{$where} is a list, so it needs 'of', the type of each item.");
            }
            $spec['of'] = self::value($spec['of'], "{$where} (its 'of')");
        } elseif ($spec['type'] === 'object') {
            if (!isset($spec['fields']) || !is_array($spec['fields']) || $spec['fields'] === []) {
                throw new \LogicException("{$where} is an object, so it needs 'fields', at least one.");
            }
            $fields = [];
            foreach ($spec['fields'] as $key => $value) {
                $fields[$key] = self::value($value, "{$where} (its field '{$key}')");
            }
            $spec['fields'] = $fields;
        }
        return $spec;
    }

    private function resourceName(): string
    {
        if ($this->resource !== null) {
            return $this->resource;
        }
        $class = static::class;
        $pos = strrpos($class, '\\');
        return $pos === false ? $class : substr($class, $pos + 1);
    }
}
