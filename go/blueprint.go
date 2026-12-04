package gudo

// Blueprint collects a resource's columns, in declaration order, and its
// composite indexes. There is one method per UDO primitive, so a definition
// reads like a Laravel migration:
//
//	t := r.Fields()
//	t.String("title").Required().Max(255)
//	t.Decimal("price", 10, 2).Required().Min(0)
//
// Field names are the snake_case column names, exactly as they appear in the
// document.
type Blueprint struct {
	names     []string
	fields    map[string]*Field
	indexes   []*CompositeIndex
	exclusive []*ExclusiveGroup
}

func newBlueprint() *Blueprint {
	return &Blueprint{fields: map[string]*Field{}}
}

// Add declares a field of any primitive type. The typed methods below are
// shorthands for it.
func (b *Blueprint) Add(name string, typ Type) *Field {
	return b.add(name, typ)
}

// add is called directly by every exported method, so the user's call site is
// always two frames up.
func (b *Blueprint) add(name string, typ Type) *Field {
	if _, ok := b.fields[name]; ok {
		failAt(2, "Field '%s' is declared twice.", name)
	}
	f := &Field{typ: typ}
	b.names = append(b.names, name)
	b.fields[name] = f
	return f
}

// String declares a string (varchar) column. An optional length sets length.
func (b *Blueprint) String(name string, length ...int) *Field {
	f := b.add(name, TypeString)
	if len(length) > 0 {
		f.Length(length[0])
	}
	return f
}

// Text declares a text column.
func (b *Blueprint) Text(name string) *Field { return b.add(name, TypeText) }

// LongText declares a longText column.
func (b *Blueprint) LongText(name string) *Field { return b.add(name, TypeLongText) }

// MediumText declares a mediumText column.
func (b *Blueprint) MediumText(name string) *Field { return b.add(name, TypeMediumText) }

// Integer declares an integer column.
func (b *Blueprint) Integer(name string) *Field { return b.add(name, TypeInteger) }

// BigInteger declares a bigInteger column.
func (b *Blueprint) BigInteger(name string) *Field { return b.add(name, TypeBigInteger) }

// TinyInteger declares a tinyInteger column.
func (b *Blueprint) TinyInteger(name string) *Field { return b.add(name, TypeTinyInteger) }

// UnsignedInteger declares an unsignedInteger column.
func (b *Blueprint) UnsignedInteger(name string) *Field { return b.add(name, TypeUnsignedInteger) }

// UnsignedTinyInteger declares an unsignedTinyInteger column.
func (b *Blueprint) UnsignedTinyInteger(name string) *Field {
	return b.add(name, TypeUnsignedTinyInteger)
}

// SmallInteger declares a smallInteger column.
func (b *Blueprint) SmallInteger(name string) *Field { return b.add(name, TypeSmallInteger) }

// UnsignedSmallInteger declares an unsignedSmallInteger column.
func (b *Blueprint) UnsignedSmallInteger(name string) *Field {
	return b.add(name, TypeUnsignedSmallInteger)
}

// UnsignedBigInteger declares an unsignedBigInteger column.
func (b *Blueprint) UnsignedBigInteger(name string) *Field {
	return b.add(name, TypeUnsignedBigInteger)
}

// Decimal declares a decimal column. Optional arguments are the precision,
// then the scale: t.Decimal("price", 10, 2).
func (b *Blueprint) Decimal(name string, precisionScale ...int) *Field {
	f := b.add(name, TypeDecimal)
	if len(precisionScale) > 2 {
		failAt(1, "Decimal('%s'): at most two arguments, precision and scale.", name)
	}
	if len(precisionScale) > 0 {
		f.Precision(precisionScale[0])
	}
	if len(precisionScale) > 1 {
		f.Scale(precisionScale[1])
	}
	return f
}

// Float declares a float column.
func (b *Blueprint) Float(name string) *Field { return b.add(name, TypeFloat) }

// Double declares a double column.
func (b *Blueprint) Double(name string) *Field { return b.add(name, TypeDouble) }

// Boolean declares a boolean column.
func (b *Blueprint) Boolean(name string) *Field { return b.add(name, TypeBoolean) }

// Date declares a date column (a bare day).
func (b *Blueprint) Date(name string) *Field { return b.add(name, TypeDate) }

// DateTime declares a dateTime column.
func (b *Blueprint) DateTime(name string) *Field { return b.add(name, TypeDateTime) }

// Timestamp declares a timestamp column.
func (b *Blueprint) Timestamp(name string) *Field { return b.add(name, TypeTimestamp) }

// Time declares a time column.
func (b *Blueprint) Time(name string) *Field { return b.add(name, TypeTime) }

// JSON declares a json column.
func (b *Blueprint) JSON(name string) *Field { return b.add(name, TypeJSON) }

// UUID declares a uuid column.
func (b *Blueprint) UUID(name string) *Field { return b.add(name, TypeUUID) }

// ForeignID declares a foreignId column. Chain References to name its target.
func (b *Blueprint) ForeignID(name string) *Field { return b.add(name, TypeForeignID) }

// Binary declares a binary column.
func (b *Blueprint) Binary(name string) *Field { return b.add(name, TypeBinary) }

// Enum declares a string column constrained to values.
func (b *Blueprint) Enum(name string, values ...string) *Field {
	f := b.add(name, TypeString)
	f.values = make([]any, len(values))
	for i, v := range values {
		f.values[i] = v
	}
	return f
}

// CompositeIndex is a multi-column index declared on the Blueprint.
type CompositeIndex struct {
	columns []string
	unique  bool
	name    string
}

// Name sets a custom index name; otherwise one is derived.
func (i *CompositeIndex) Name(name string) *CompositeIndex { i.name = name; return i }

// Index declares a composite non-unique index over two or more columns.
// Single-column indexes belong on the field (Field.Index, Field.Unique).
func (b *Blueprint) Index(columns ...string) *CompositeIndex {
	return b.addIndex(columns, false)
}

// Unique declares a composite unique index over two or more columns.
func (b *Blueprint) Unique(columns ...string) *CompositeIndex {
	return b.addIndex(columns, true)
}

func (b *Blueprint) addIndex(columns []string, unique bool) *CompositeIndex {
	if len(columns) < 2 {
		failAt(2, "Composite indexes need at least 2 columns; use .Index() or .Unique() on the field for single columns.")
	}
	i := &CompositeIndex{columns: append([]string(nil), columns...), unique: unique}
	b.indexes = append(b.indexes, i)
	return i
}

// ExclusiveGroup is a group of nullable columns of which at most one holds a
// value. The factories fill the first and leave the others null.
type ExclusiveGroup struct {
	columns  []string
	required bool
}

// Required means exactly one of the columns holds a value, not at most one.
func (g *ExclusiveGroup) Required() *ExclusiveGroup { g.required = true; return g }

// Exclusive declares nullable columns of which at most one holds a value,
// such as a start instant or a start day.
func (b *Blueprint) Exclusive(columns ...string) *ExclusiveGroup {
	if len(columns) < 2 {
		failAt(1, "An exclusive group needs at least 2 columns.")
	}
	g := &ExclusiveGroup{columns: append([]string(nil), columns...)}
	b.exclusive = append(b.exclusive, g)
	return g
}

func (b *Blueprint) exclusiveArray() []any {
	out := make([]any, 0, len(b.exclusive))
	for _, g := range b.exclusive {
		o := newObject()
		o.set("columns", g.columns)
		if g.required {
			o.set("required", true)
		}
		out = append(out, o)
	}
	return out
}

func (b *Blueprint) fieldsObject() *object {
	o := newObject()
	for _, name := range b.names {
		o.set(name, b.fields[name].toObject())
	}
	return o
}

func (b *Blueprint) indexesArray() []any {
	out := make([]any, 0, len(b.indexes))
	for _, i := range b.indexes {
		o := newObject()
		o.set("columns", i.columns)
		if i.unique {
			o.set("unique", true)
		}
		if i.name != "" {
			o.set("name", i.name)
		}
		out = append(out, o)
	}
	return out
}
