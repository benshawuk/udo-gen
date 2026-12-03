package gudo

// Value is the type of a value the API sends that is not a column: a resource
// field, or any part of one. A Type is a Value (any primitive but
// TypeForeignID), and so are ListOf and ObjectOf:
//
//	r.ResourceField("can_edit", gudo.TypeBoolean)
//	r.ResourceField("roles", gudo.ListOf(gudo.TypeString))
//	r.ResourceField("watchers", gudo.ListOf(gudo.ObjectOf(func(o *gudo.ValueFields) {
//		o.Field("id", gudo.TypeInteger)
//		o.Field("since_on", gudo.TypeDate)
//	})))
type Value interface {
	// valueObject is the canonical form, without the nullable and values
	// facets, which belong to the declaration that uses the value.
	valueObject() *object
}

func (t Type) valueObject() *object {
	o := newObject()
	o.set("type", string(t))
	return o
}

type listValue struct{ of Value }

func (l listValue) valueObject() *object {
	o := newObject()
	o.set("type", "list")
	o.set("of", l.of.valueObject())
	return o
}

// ListOf is a list whose every item is of.
func ListOf(of Value) Value {
	checkValue(1, of)
	return listValue{of: of}
}

type objectValue struct{ fields *ValueFields }

func (v objectValue) valueObject() *object {
	o := newObject()
	o.set("type", "object")
	o.set("fields", v.fields.toObject())
	return o
}

// ObjectOf is an object whose keys define declares, in the order it declares
// them, which is the order they are sent in. It needs at least one.
func ObjectOf(define func(o *ValueFields)) Value {
	fields := &ValueFields{fields: map[string]*ValueField{}}
	define(fields)
	if len(fields.names) == 0 {
		failAt(1, "ObjectOf declares no fields: an object value needs at least one.")
	}
	return objectValue{fields: fields}
}

// ValueFields collects the keys of an ObjectOf value.
type ValueFields struct {
	names  []string
	fields map[string]*ValueField
}

// ValueField is one key of an ObjectOf value. Chain Nullable and Values.
type ValueField struct{ decl valueDecl }

// Field declares a key of the object and its value type.
func (o *ValueFields) Field(name string, v Value) *ValueField {
	if _, ok := o.fields[name]; ok {
		failAt(1, "Object field '%s' is declared twice.", name)
	}
	checkValue(1, v)
	f := &ValueField{decl: valueDecl{v: v}}
	o.names = append(o.names, name)
	o.fields[name] = f
	return f
}

// Nullable allows null as well as the declared type.
func (f *ValueField) Nullable() *ValueField { f.decl.nullable = true; return f }

// Values makes a scalar an enum: the value is always one of these, strings or
// numbers. A list or object cannot be an enum.
func (f *ValueField) Values(values ...any) *ValueField {
	f.decl.setValues(2, values)
	return f
}

func (o *ValueFields) toObject() *object {
	out := newObject()
	for _, name := range o.names {
		out.set(name, o.fields[name].decl.toObject())
	}
	return out
}

// ResourceField is a value the API resource adds that is neither a column
// nor an accessor. Chain Nullable and Values.
type ResourceField struct{ decl valueDecl }

// Nullable allows null as well as the declared type.
func (f *ResourceField) Nullable() *ResourceField { f.decl.nullable = true; return f }

// Values makes a scalar an enum: the value is always one of these, strings or
// numbers. A list or object cannot be an enum.
func (f *ResourceField) Values(values ...any) *ResourceField {
	f.decl.setValues(2, values)
	return f
}

// valueDecl is a value with the facets of the place it is declared.
type valueDecl struct {
	v        Value
	nullable bool
	values   []any
}

func (d *valueDecl) setValues(skip int, values []any) {
	if _, ok := d.v.(Type); !ok {
		failAt(skip, "Values: only a scalar value can be an enum, not a list or an object.")
	}
	if len(values) == 0 {
		failAt(skip, "Values: an enum needs at least one value.")
	}
	out := make([]any, 0, len(values))
	for _, value := range values {
		v, err := scalar(value, false, false)
		if err != nil {
			failAt(skip, "Values: %v", err)
		}
		out = append(out, v)
	}
	d.values = out
}

func (d *valueDecl) toObject() *object {
	o := d.v.valueObject()
	if d.values != nil {
		o.set("values", d.values)
	}
	if d.nullable {
		o.set("nullable", true)
	}
	return o
}

// checkValue rejects what cannot be a value: nil, and a foreign key, which is
// a column and never a value the resource computes.
func checkValue(skip int, v Value) {
	if v == nil {
		failAt(skip+1, "a value type is required, e.g. gudo.TypeString or gudo.ListOf(...).")
	}
	if t, ok := v.(Type); ok && t == TypeForeignID {
		failAt(skip+1, "foreignId is a column type, not a value type: use gudo.TypeInteger.")
	}
}
