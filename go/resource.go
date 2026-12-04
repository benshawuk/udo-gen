package gudo

import (
	"bytes"
	"fmt"
)

// Resource is one UDO document under construction. The evaluator creates it,
// named after the file (Product.gudo.go declares Product), and hands it to the
// file's definition function:
//
//	func Product(r *gudo.Resource) {
//		r.Table("products").SoftDeletes()
//
//		t := r.Fields()
//		t.String("title").Required().Max(255)
//	}
//
// Every setting left alone keeps its schema default and is omitted from the
// document, exactly as PUDO does.
type Resource struct {
	name          string
	typeOnly      bool
	table         string
	noTimestamps  bool
	softDeletes   bool
	controller    *ControllerConfig
	controllerRaw string
	transformer   string
	request       string
	noFactory     bool
	tenant        any
	writes        Writes
	routeKey      string
	refPrefix     string
	nav           *NavConfig
	appendNames   []string
	appends       map[string]*Appended
	fieldNames    []string
	resFields     map[string]*ResourceField
	fields        *Blueprint
	relations     *Relations
	views         *Views
}

// New starts a resource named name (PascalCase). The evaluator calls it for
// you; it is exported for tests and tools that build documents directly.
func New(name string) *Resource {
	return &Resource{
		name:      name,
		appends:   map[string]*Appended{},
		resFields: map[string]*ResourceField{},
		fields:    newBlueprint(),
		relations: newRelations(),
		views:     &Views{},
	}
}

// Writes says which write endpoints the generated resource offers.
type Writes string

// The write modes the schema allows.
const (
	// WritesOpen is full CRUD, the default.
	WritesOpen Writes = "open"
	// WritesReadonly registers index and show only.
	WritesReadonly Writes = "readonly"
	// WritesCustom registers index and show, leaving every write to the
	// hand-written extension controller.
	WritesCustom Writes = "custom"
)

// Name overrides the resource name, which otherwise comes from the file name.
func (r *Resource) Name(name string) *Resource { r.name = name; return r }

// TypeOnly marks a type-only description: a model udo-gen does not generate
// (a framework package or the app owns its table, model and endpoints). It
// yields the frontend types and nothing else.
func (r *Resource) TypeOnly() *Resource { r.typeOnly = true; return r }

// Table sets the DB table name, which otherwise is the snake_case plural of
// the resource.
func (r *Resource) Table(table string) *Resource { r.table = table; return r }

// Timestamps switches the created_at and updated_at columns (on by default).
func (r *Resource) Timestamps(on bool) *Resource { r.noTimestamps = !on; return r }

// SoftDeletes adds the deleted_at column and the SoftDeletes trait.
func (r *Resource) SoftDeletes() *Resource { r.softDeletes = true; return r }

// Controller configures the generated "auto" controller's knobs.
func (r *Resource) Controller(config *ControllerConfig) *Resource {
	r.controller, r.controllerRaw = config, ""
	return r
}

// CustomController means you write the controller yourself.
func (r *Resource) CustomController() *Resource {
	r.controller, r.controllerRaw = nil, "custom"
	return r
}

// CustomTransformer means you write the API Resource transformer yourself.
func (r *Resource) CustomTransformer() *Resource { r.transformer = "custom"; return r }

// CustomRequest means you write the FormRequest yourself.
func (r *Resource) CustomRequest() *Resource { r.request = "custom"; return r }

// NoFactory skips the Laravel factory.
func (r *Resource) NoFactory() *Resource { r.noFactory = true; return r }

// Tenant scopes the resource to its tenant by column key. Leave the tenant
// alone to inherit the project's tenant.key.
func (r *Resource) Tenant(key string) *Resource { r.tenant = key; return r }

// NoTenant opts the resource out of tenancy, whatever the project says.
func (r *Resource) NoTenant() *Resource { r.tenant = false; return r }

// TenantConfig sets the tenant in its object form, which can name the key
// and override the project's tenant.parentValidation.
func (r *Resource) TenantConfig() *TenantConfig {
	t := &TenantConfig{}
	r.tenant = t
	return t
}

// TenantConfig is the object form of a resource's tenant.
type TenantConfig struct {
	key              string
	parentValidation *bool
}

// Key names the tenant column.
func (t *TenantConfig) Key(column string) *TenantConfig { t.key = column; return t }

// ParentValidation overrides the project's tenant.parentValidation.
func (t *TenantConfig) ParentValidation(on bool) *TenantConfig {
	t.parentValidation = &on
	return t
}

// Writes sets which write endpoints are generated (WritesOpen by default).
func (r *Resource) Writes(mode Writes) *Resource { r.writes = mode; return r }

// RouteKey names the field member URLs address a row by instead of its
// numeric id, e.g. "reference". It must be a unique, non-nullable string
// field, and is immutable after create. With Format("reference") on that field
// the server issues it on store: {tenant code or prefix}-{year}-{NNNN}.
func (r *Resource) RouteKey(field string) *Resource { r.routeKey = field; return r }

// ReferencePrefix sets the fixed prefix of the issued references of a
// resource that is not tenant-scoped: "inv" gives inv-2026-0001.
func (r *Resource) ReferencePrefix(prefix string) *Resource { r.refPrefix = prefix; return r }

// Nav adds the resource to the sidebar. Chain Section, Icon and Order.
func (r *Resource) Nav() *NavConfig {
	r.nav = &NavConfig{}
	return r.nav
}

// NavConfig is the resource's sidebar entry.
type NavConfig struct {
	section, icon string
	order         *int
}

// Section is the sidebar section's translation key.
func (n *NavConfig) Section(section string) *NavConfig { n.section = section; return n }

// Icon is a Lucide icon name.
func (n *NavConfig) Icon(icon string) *NavConfig { n.icon = icon; return n }

// Order positions the entry within its section.
func (n *NavConfig) Order(order int) *NavConfig { n.order = &order; return n }

// Appended is a computed accessor appended to serialisation.
type Appended struct {
	typ           Type
	nullable      bool
	values        []any
	notInResource bool
}

// Nullable marks the appended attribute as nullable.
func (a *Appended) Nullable() *Appended { a.nullable = true; return a }

// Values makes the appended attribute an enum: the accessor always returns
// one of these, strings or numbers.
func (a *Appended) Values(values ...any) *Appended {
	out := make([]any, 0, len(values))
	for _, value := range values {
		v, err := scalar(value, false, false)
		if err != nil {
			failAt(1, "Values: %v", err)
		}
		out = append(out, v)
	}
	if len(out) == 0 {
		failAt(1, "Values: an enum needs at least one value.")
	}
	a.values = out
	return a
}

// NotInResource leaves the appended attribute out of the API resource. It
// still appears where the row is serialised whole (a loaded relation).
func (a *Appended) NotInResource() *Appended { a.notInResource = true; return a }

// ResourceField declares a value the API resource adds that is neither a
// column nor an accessor (can_edit for the signed-in user, a count), in the
// order it is sent, after the appends. The generated resource gets it from a
// hook you write. It never appears in a loaded relation.
func (r *Resource) ResourceField(name string, v Value) *ResourceField {
	if _, ok := r.resFields[name]; ok {
		failAt(1, "Resource field '%s' is declared twice.", name)
	}
	checkValue(1, v)
	f := &ResourceField{decl: valueDecl{v: v}}
	r.fieldNames = append(r.fieldNames, name)
	r.resFields[name] = f
	return f
}

// Append declares a computed accessor (Laravel $appends) with its read-only
// type. The accessor body lives in the model extension.
func (r *Resource) Append(name string, typ Type) *Appended {
	if _, ok := r.appends[name]; ok {
		failAt(1, "Append '%s' is declared twice.", name)
	}
	a := &Appended{typ: typ}
	r.appendNames = append(r.appendNames, name)
	r.appends[name] = a
	return a
}

// Fields is the Blueprint every column is declared on.
func (r *Resource) Fields() *Blueprint { return r.fields }

// Relations is where relationships not implied by a foreignId are declared.
func (r *Resource) Relations() *Relations { return r.relations }

// Views is where the form, table and card overrides are declared.
func (r *Resource) Views() *Views { return r.views }

func (r *Resource) document() *object {
	doc := newObject()
	doc.set("udoVersion", 1)
	doc.set("resource", r.name)
	if r.typeOnly {
		doc.set("typeOnly", true)
	}
	if r.table != "" {
		doc.set("table", r.table)
	}
	if r.noTimestamps {
		doc.set("timestamps", false)
	}
	if r.softDeletes {
		doc.set("softDeletes", true)
	}
	if r.controller != nil {
		doc.set("controller", r.controller.toObject())
	} else if r.controllerRaw != "" {
		doc.set("controller", r.controllerRaw)
	}
	if r.transformer != "" {
		doc.set("transformer", r.transformer)
	}
	if r.request != "" {
		doc.set("request", r.request)
	}
	if r.noFactory {
		doc.set("factory", false)
	}
	switch t := r.tenant.(type) {
	case string, bool:
		doc.set("tenant", t)
	case *TenantConfig:
		o := newObject()
		if t.key != "" {
			o.set("key", t.key)
		}
		if t.parentValidation != nil {
			o.set("parentValidation", *t.parentValidation)
		}
		doc.set("tenant", o)
	}
	if r.writes != "" && r.writes != WritesOpen {
		doc.set("writes", string(r.writes))
	}
	if r.routeKey != "" {
		doc.set("routeKey", r.routeKey)
	}
	if r.refPrefix != "" {
		o := newObject()
		o.set("prefix", r.refPrefix)
		doc.set("reference", o)
	}
	if r.nav != nil {
		o := newObject()
		if r.nav.section != "" {
			o.set("section", r.nav.section)
		}
		if r.nav.icon != "" {
			o.set("icon", r.nav.icon)
		}
		if r.nav.order != nil {
			o.set("order", *r.nav.order)
		}
		doc.set("nav", o)
	}

	if len(r.fields.names) == 0 {
		failAt(-1, "%s declares no fields.", r.name)
	}
	doc.set("fields", r.fields.fieldsObject())

	if rels := r.relations.toObject(); !rels.empty() {
		doc.set("relationships", rels)
	}
	if len(r.appendNames) > 0 {
		o := newObject()
		for _, name := range r.appendNames {
			a := r.appends[name]
			ao := newObject()
			ao.set("type", string(a.typ))
			if a.nullable {
				ao.set("nullable", true)
			}
			if a.values != nil {
				ao.set("values", a.values)
			}
			if a.notInResource {
				ao.set("inResource", false)
			}
			o.set(name, ao)
		}
		doc.set("appends", o)
	}
	if len(r.fieldNames) > 0 {
		o := newObject()
		for _, name := range r.fieldNames {
			o.set(name, r.resFields[name].decl.toObject())
		}
		doc.set("resourceFields", o)
	}
	if len(r.fields.indexes) > 0 {
		doc.set("indexes", r.fields.indexesArray())
	}
	if len(r.fields.exclusive) > 0 {
		doc.set("exclusive", r.fields.exclusiveArray())
	}
	if views := r.views.toObject(); !views.empty() {
		doc.set("views", views)
	}
	return doc
}

// JSON assembles the canonical UDO v1 document as indented JSON. It reports
// authoring mistakes (a field declared twice, no fields) as an error.
func (r *Resource) JSON() (out []byte, err error) {
	defer func() {
		if p := recover(); p != nil {
			e, ok := p.(*Error)
			if !ok {
				panic(p)
			}
			err = e
		}
	}()
	var buf bytes.Buffer
	if err := encode(&buf, r.document(), ""); err != nil {
		return nil, fmt.Errorf("%s: %w", r.name, err)
	}
	buf.WriteByte('\n')
	return buf.Bytes(), nil
}
