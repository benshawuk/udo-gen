package gudo

// Relations collects the relationships NOT implied by a foreignId field.
// belongsTo is inferred from ForeignID(...).References(...), so it has no
// method here.
type Relations struct {
	names     []string
	relations map[string]*Relation
}

func newRelations() *Relations {
	return &Relations{relations: map[string]*Relation{}}
}

// Relation is the fluent builder for one declared relationship.
type Relation struct {
	typ        string
	model      string
	foreignKey string
	localKey   string
	pivot      string
	morphName  string
	models     []string

	pivotColumns    *Blueprint
	pivotTimestamps *bool
	pivotMigration  *bool
	foreignPivotKey string
	relatedPivotKey string
	sync            []string
}

// add is called directly by every exported method, so the user's call site is
// always two frames up.
func (r *Relations) add(name, typ, model string) *Relation {
	if _, ok := r.relations[name]; ok {
		failAt(2, "Relationship '%s' is declared twice.", name)
	}
	rel := &Relation{typ: typ, model: model}
	r.names = append(r.names, name)
	r.relations[name] = rel
	return rel
}

// HasOne declares a hasOne relationship to model.
func (r *Relations) HasOne(name, model string) *Relation { return r.add(name, "hasOne", model) }

// HasMany declares a hasMany relationship to model.
func (r *Relations) HasMany(name, model string) *Relation { return r.add(name, "hasMany", model) }

// BelongsToMany declares a belongsToMany relationship to model. Chain Pivot to
// name the pivot table.
func (r *Relations) BelongsToMany(name, model string) *Relation {
	return r.add(name, "belongsToMany", model)
}

// MorphMany declares a morphMany relationship. Chain MorphName, e.g.
// "commentable".
func (r *Relations) MorphMany(name, model string) *Relation {
	return r.add(name, "morphMany", model)
}

// MorphTo declares a morphTo relationship, the child side of a morphMany.
func (r *Relations) MorphTo(name, model string) *Relation { return r.add(name, "morphTo", model) }

// ForeignKey overrides the FK column, which otherwise follows Laravel's
// convention.
func (rel *Relation) ForeignKey(column string) *Relation { rel.foreignKey = column; return rel }

// LocalKey overrides the local key, which otherwise is "id".
func (rel *Relation) LocalKey(column string) *Relation { rel.localKey = column; return rel }

// Pivot names the pivot table of a belongsToMany.
func (rel *Relation) Pivot(table string) *Relation { rel.pivot = table; return rel }

// PivotColumns declares the pivot's own columns beyond its two keys, on a
// Blueprint as fields are:
//
//	rel.BelongsToMany("tags", "Tag").PivotColumns(func(t *gudo.Blueprint) {
//		t.Enum("role", "lead", "member")
//	})
func (rel *Relation) PivotColumns(declare func(t *Blueprint)) *Relation {
	t := newBlueprint()
	declare(t)
	if len(t.indexes) > 0 {
		failAt(1, "Pivot columns cannot declare composite indexes.")
	}
	if len(t.names) > 0 {
		rel.pivotColumns = t
	}
	return rel
}

// PivotTimestamps gives the pivot rows created_at and updated_at, set on
// attach.
func (rel *Relation) PivotTimestamps() *Relation {
	on := true
	rel.pivotTimestamps = &on
	return rel
}

// PivotOwnedElsewhere says the pivot table is created elsewhere, so udo gen
// writes no migration for it.
func (rel *Relation) PivotOwnedElsewhere() *Relation {
	off := false
	rel.pivotMigration = &off
	return rel
}

// PivotMigration says udo gen writes the pivot's create migration even in an
// app whose migrations have moved on past both of its tables (an existing app,
// where the table might already exist; see docs/SPEC.md 3.3).
func (rel *Relation) PivotMigration() *Relation {
	on := true
	rel.pivotMigration = &on
	return rel
}

// PivotKeys names the pivot's two key columns, the declaring model's then
// the related model's ("follower_id", "followed_id"). A model related to
// itself needs them.
func (rel *Relation) PivotKeys(foreignPivotKey, relatedPivotKey string) *Relation {
	rel.foreignPivotKey = foreignPivotKey
	rel.relatedPivotKey = relatedPivotKey
	return rel
}

// SyncVia says how the API writes the relation: "payload" (store and update
// carry the related ids) and "endpoint" (PUT, POST and DELETE on
// /api/{table}/{key}/{relation} sync, attach and detach). Default: none.
func (rel *Relation) SyncVia(ways ...string) *Relation {
	var out []string
	for _, way := range ways {
		if way != "payload" && way != "endpoint" {
			failAt(1, "SyncVia takes \"payload\" or \"endpoint\", not %q.", way)
		}
		seen := false
		for _, w := range out {
			seen = seen || w == way
		}
		if !seen {
			out = append(out, way)
		}
	}
	rel.sync = out
	return rel
}

// MorphName is the morph name of a morphMany or morphTo, e.g. "commentable".
func (rel *Relation) MorphName(name string) *Relation { rel.morphName = name; return rel }

// Models lists every model that can be the parent of a morphTo, for the
// frontend type.
func (rel *Relation) Models(names ...string) *Relation {
	if len(names) == 0 {
		failAt(1, "Models: name at least one model.")
	}
	rel.models = append([]string(nil), names...)
	return rel
}

func (r *Relations) toObject() *object {
	o := newObject()
	for _, name := range r.names {
		rel := r.relations[name]
		ro := newObject()
		ro.set("type", rel.typ)
		ro.set("model", rel.model)
		if rel.foreignKey != "" {
			ro.set("foreignKey", rel.foreignKey)
		}
		if rel.localKey != "" {
			ro.set("localKey", rel.localKey)
		}
		if rel.pivotColumns != nil || rel.pivotTimestamps != nil || rel.pivotMigration != nil ||
			rel.foreignPivotKey != "" || rel.sync != nil {
			// The object form, as soon as the pivot declares more than its table.
			po := newObject()
			if rel.pivot != "" {
				po.set("table", rel.pivot)
			}
			if rel.pivotColumns != nil {
				po.set("columns", rel.pivotColumns.fieldsObject())
			}
			if rel.pivotTimestamps != nil {
				po.set("timestamps", *rel.pivotTimestamps)
			}
			if rel.pivotMigration != nil {
				po.set("migration", *rel.pivotMigration)
			}
			if rel.foreignPivotKey != "" {
				po.set("foreignPivotKey", rel.foreignPivotKey)
			}
			if rel.relatedPivotKey != "" {
				po.set("relatedPivotKey", rel.relatedPivotKey)
			}
			if rel.sync != nil {
				po.set("sync", rel.sync)
			}
			ro.set("pivot", po)
		} else if rel.pivot != "" {
			ro.set("pivot", rel.pivot)
		}
		if rel.morphName != "" {
			ro.set("morphName", rel.morphName)
		}
		if rel.models != nil {
			ro.set("models", rel.models)
		}
		o.set(name, ro)
	}
	return o
}
