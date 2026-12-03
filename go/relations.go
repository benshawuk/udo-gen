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
		if rel.pivot != "" {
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
