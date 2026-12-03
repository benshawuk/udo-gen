package gudo

// Type is a UDO primitive column type, as named in the v1 schema. The
// Blueprint has one method per type; the constants are for appends.
type Type string

// The UDO v1 primitive types.
const (
	TypeString               Type = "string"
	TypeText                 Type = "text"
	TypeLongText             Type = "longText"
	TypeMediumText           Type = "mediumText"
	TypeInteger              Type = "integer"
	TypeBigInteger           Type = "bigInteger"
	TypeTinyInteger          Type = "tinyInteger"
	TypeUnsignedInteger      Type = "unsignedInteger"
	TypeUnsignedTinyInteger  Type = "unsignedTinyInteger"
	TypeSmallInteger         Type = "smallInteger"
	TypeUnsignedSmallInteger Type = "unsignedSmallInteger"
	TypeUnsignedBigInteger   Type = "unsignedBigInteger"
	TypeDecimal              Type = "decimal"
	TypeFloat                Type = "float"
	TypeDouble               Type = "double"
	TypeBoolean              Type = "boolean"
	TypeDate                 Type = "date"
	TypeDateTime             Type = "dateTime"
	TypeTimestamp            Type = "timestamp"
	TypeTime                 Type = "time"
	TypeJSON                 Type = "json"
	TypeUUID                 Type = "uuid"
	TypeForeignID            Type = "foreignId"
	TypeBinary               Type = "binary"
)

// OnDelete is a foreign key's ON DELETE behaviour.
type OnDelete string

// The four ON DELETE behaviours the schema allows.
const (
	Cascade  OnDelete = "cascade"
	Restrict OnDelete = "restrict"
	SetNull  OnDelete = "set null"
	NoAction OnDelete = "no action"
)

// Field is the fluent builder for one column, returned by the Blueprint type
// methods. Every setter returns the field, so a declaration reads like a
// Laravel migration column:
//
//	t.String("title").Required().Max(255)
type Field struct {
	typ          Type
	format       string
	required     bool
	nullable     bool
	unique       bool
	index        bool
	hasDefault   bool
	def          any
	max, min     *float64
	length       *int
	precision    *int
	scale        *int
	values       []any
	references   string
	onDelete     OnDelete
	displayField string
	label        string
	hidden       bool
	cast         string
	belongsTo    any
	notInRes     bool
	renamedFrom  string
	backend      []string
	frontend     []string
	skipBackend  []string
	skipFrontend []string
	widget       string
	help         string
	placeholder  string
	uiFormat     string
}

// Format sets the semantic flavour, e.g. "email", "slug", "markdown". It
// drives the default widget and validation.
func (f *Field) Format(format string) *Field { f.format = format; return f }

// Required makes the field required on create.
func (f *Field) Required() *Field { f.required = true; return f }

// Nullable allows NULL in the column.
func (f *Field) Nullable() *Field { f.nullable = true; return f }

// Unique adds a unique constraint and index on this column.
func (f *Field) Unique() *Field { f.unique = true; return f }

// Index adds a single-column non-unique index. Composite indexes live on the
// Blueprint (Blueprint.Index).
func (f *Field) Index() *Field { f.index = true; return f }

// Default sets the column default: a string, any Go number, a bool, or nil
// for an explicit NULL default.
func (f *Field) Default(value any) *Field {
	v, err := scalar(value, true, true)
	if err != nil {
		failAt(1, "Default: %v", err)
	}
	f.hasDefault, f.def = true, v
	return f
}

// Max is the maximum length for strings, or the maximum value for numbers.
func (f *Field) Max(max float64) *Field { f.max = &max; return f }

// Min is the minimum length for strings, or the minimum value for numbers.
func (f *Field) Min(min float64) *Field { f.min = &min; return f }

// Length is an exact length, e.g. char(N) or string(N).
func (f *Field) Length(length int) *Field { f.length = &length; return f }

// Precision is the decimal precision (total digits).
func (f *Field) Precision(precision int) *Field { f.precision = &precision; return f }

// Scale is the decimal scale (digits after the point).
func (f *Field) Scale(scale int) *Field { f.scale = &scale; return f }

// Values sets the allowed values of an enum field: strings or numbers.
// Blueprint.Enum is the usual way in for a string enum.
func (f *Field) Values(values ...any) *Field {
	out := make([]any, 0, len(values))
	for _, value := range values {
		v, err := scalar(value, false, false)
		if err != nil {
			failAt(1, "Values: %v", err)
		}
		out = append(out, v)
	}
	f.values = out
	return f
}

// References names the "table.column" a foreignId points at. It implies a
// belongsTo relationship.
func (f *Field) References(tableDotColumn string) *Field { f.references = tableDotColumn; return f }

// OnDelete sets the foreign key's ON DELETE behaviour.
func (f *Field) OnDelete(behaviour OnDelete) *Field { f.onDelete = behaviour; return f }

// CascadeOnDelete is OnDelete(Cascade).
func (f *Field) CascadeOnDelete() *Field { return f.OnDelete(Cascade) }

// RestrictOnDelete is OnDelete(Restrict).
func (f *Field) RestrictOnDelete() *Field { return f.OnDelete(Restrict) }

// NullOnDelete is OnDelete(SetNull).
func (f *Field) NullOnDelete() *Field { return f.OnDelete(SetNull) }

// NoActionOnDelete is OnDelete(NoAction).
func (f *Field) NoActionOnDelete() *Field { return f.OnDelete(NoAction) }

// DisplayField is the related row's field shown in pickers, e.g. "name".
func (f *Field) DisplayField(field string) *Field { f.displayField = field; return f }

// Label overrides the translation key, by convention
// "{resource}.fields.{field_name}".
func (f *Field) Label(translationKey string) *Field { f.label = translationKey; return f }

// Hidden drops the field from API serialisation (Laravel $hidden) and the read
// Shape. It stays writable, so use it for secrets and password hashes.
func (f *Field) Hidden() *Field { f.hidden = true; return f }

// Cast overrides the inferred Eloquent cast, e.g. "hashed", "encrypted".
func (f *Field) Cast(cast string) *Field { f.cast = cast; return f }

// BelongsTo names the belongsTo relation a foreignId implies, for a key whose
// name does not give it ("reviewed_by" -> "reviewer"). The default is the key
// without _id, in camelCase.
func (f *Field) BelongsTo(name string) *Field { f.belongsTo = name; return f }

// NoBelongsTo declares a foreignId that implies no relation at all.
func (f *Field) NoBelongsTo() *Field { f.belongsTo = false; return f }

// NotInResource leaves the column out of the API resource. It still appears
// where the row is serialised whole (a loaded relation); unlike Hidden, it is
// not in Laravel's $hidden.
func (f *Field) NotInResource() *Field { f.notInRes = true; return f }

// RenamedFrom records the field's previous name, so `udo migrate` emits a
// renameColumn instead of a drop plus an add.
func (f *Field) RenamedFrom(previousName string) *Field { f.renamedFrom = previousName; return f }

// BackendRules appends extra Laravel validation rules, e.g.
// "unique:products,slug".
func (f *Field) BackendRules(rules ...string) *Field {
	f.backend = append(f.backend, rules...)
	return f
}

// FrontendRules appends extra frontend-only validation rules.
func (f *Field) FrontendRules(rules ...string) *Field {
	f.frontend = append(f.frontend, rules...)
	return f
}

// SkipBackendRules drops shared semantic rules (e.g. "max") on the backend only.
func (f *Field) SkipBackendRules(rules ...string) *Field {
	f.skipBackend = append(f.skipBackend, rules...)
	return f
}

// SkipFrontendRules drops shared semantic rules (e.g. "max") on the frontend only.
func (f *Field) SkipFrontendRules(rules ...string) *Field {
	f.skipFrontend = append(f.skipFrontend, rules...)
	return f
}

// Widget overrides the default form widget, e.g. "textarea".
func (f *Field) Widget(widget string) *Field { f.widget = widget; return f }

// Help is the translation key of the field's help text.
func (f *Field) Help(translationKey string) *Field { f.help = translationKey; return f }

// Placeholder is the translation key of the field's placeholder text.
func (f *Field) Placeholder(translationKey string) *Field { f.placeholder = translationKey; return f }

// DisplayFormat is a display format hint, e.g. "currency:USD" (ui.format).
func (f *Field) DisplayFormat(format string) *Field { f.uiFormat = format; return f }

func (f *Field) toObject() *object {
	o := newObject()
	o.set("type", string(f.typ))
	if f.format != "" {
		o.set("format", f.format)
	}
	if f.required {
		o.set("required", true)
	}
	if f.nullable {
		o.set("nullable", true)
	}
	if f.unique {
		o.set("unique", true)
	}
	if f.index {
		o.set("index", true)
	}
	if f.hasDefault {
		o.set("default", f.def)
	}
	if f.max != nil {
		o.set("max", *f.max)
	}
	if f.min != nil {
		o.set("min", *f.min)
	}
	if f.length != nil {
		o.set("length", *f.length)
	}
	if f.precision != nil {
		o.set("precision", *f.precision)
	}
	if f.scale != nil {
		o.set("scale", *f.scale)
	}
	if f.values != nil {
		o.set("values", f.values)
	}
	if f.references != "" {
		o.set("references", f.references)
	}
	if f.onDelete != "" {
		o.set("onDelete", string(f.onDelete))
	}
	if f.displayField != "" {
		o.set("displayField", f.displayField)
	}
	if f.label != "" {
		o.set("label", f.label)
	}
	if f.hidden {
		o.set("hidden", true)
	}
	if f.cast != "" {
		o.set("cast", f.cast)
	}
	if f.belongsTo != nil {
		o.set("belongsTo", f.belongsTo)
	}
	if f.notInRes {
		o.set("inResource", false)
	}
	if f.renamedFrom != "" {
		o.set("renamedFrom", f.renamedFrom)
	}

	validation := newObject()
	if len(f.backend) > 0 {
		validation.set("backend", f.backend)
	}
	if len(f.frontend) > 0 {
		validation.set("frontend", f.frontend)
	}
	skip := newObject()
	if len(f.skipBackend) > 0 {
		skip.set("backend", f.skipBackend)
	}
	if len(f.skipFrontend) > 0 {
		skip.set("frontend", f.skipFrontend)
	}
	if !skip.empty() {
		validation.set("skip", skip)
	}
	if !validation.empty() {
		o.set("validation", validation)
	}

	ui := newObject()
	if f.widget != "" {
		ui.set("widget", f.widget)
	}
	if f.help != "" {
		ui.set("help", f.help)
	}
	if f.placeholder != "" {
		ui.set("placeholder", f.placeholder)
	}
	if f.uiFormat != "" {
		ui.set("format", f.uiFormat)
	}
	if !ui.empty() {
		o.set("ui", ui)
	}
	return o
}
