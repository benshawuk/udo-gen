package gudo

// Views collects the optional form, table and card overrides. Only declare a
// view to override the default "all fields, declared order":
//
//	v := r.Views()
//	v.Form().Fields("title", "slug", "status").Layout(gudo.TwoColumn)
//	v.Table().Columns(gudo.Col("title").Sortable(), gudo.Col("author.name"))
//	v.Card().Title("title").Subtitle("author.name")
type Views struct {
	form  *FormView
	table *TableView
	card  *CardView
}

// Layout is a form layout.
type Layout string

// The form layouts the schema allows.
const (
	SingleColumn Layout = "single-column"
	TwoColumn    Layout = "two-column"
)

// Align is a table column's alignment.
type Align string

// The column alignments the schema allows.
const (
	AlignLeft   Align = "left"
	AlignCenter Align = "center"
	AlignRight  Align = "right"
)

// FormView overrides the generated form.
type FormView struct {
	fields []string
	layout Layout
}

// Form starts (or restarts) the form override.
func (v *Views) Form() *FormView {
	v.form = &FormView{}
	return v.form
}

// Fields lists the form's fields in order; fields not listed are left out.
func (f *FormView) Fields(fields ...string) *FormView {
	f.fields = append([]string{}, fields...)
	return f
}

// Layout sets the form layout.
func (f *FormView) Layout(layout Layout) *FormView { f.layout = layout; return f }

// TableView overrides the generated index table.
type TableView struct {
	columns     []*Column
	search      []string
	defaultSort string
	pageSize    int
	hasColumns  bool
	hasSearch   bool
}

// Table starts (or restarts) the table override.
func (v *Views) Table() *TableView {
	v.table = &TableView{}
	return v.table
}

// Columns lists the table's columns in order.
func (t *TableView) Columns(columns ...*Column) *TableView {
	t.columns, t.hasColumns = append([]*Column{}, columns...), true
	return t
}

// Search lists the fields included in the table's full-text search.
func (t *TableView) Search(fields ...string) *TableView {
	t.search, t.hasSearch = append([]string{}, fields...), true
	return t
}

// DefaultSort is the default sort; a leading "-" means descending.
func (t *TableView) DefaultSort(sort string) *TableView { t.defaultSort = sort; return t }

// PageSize is the number of rows per page (1 to 200).
func (t *TableView) PageSize(size int) *TableView { t.pageSize = size; return t }

// Column is one table column. With no options set it is written as the bare
// field name (the schema's shorthand); otherwise as an object.
type Column struct {
	field    string
	label    string
	sortable bool
	align    Align
	badge    bool
	format   string
}

// Col starts a table column for field, which may be a dotted path such as
// "category.name".
func Col(field string) *Column { return &Column{field: field} }

// Label overrides the column heading's translation key.
func (c *Column) Label(translationKey string) *Column { c.label = translationKey; return c }

// Sortable lets the user sort by this column.
func (c *Column) Sortable() *Column { c.sortable = true; return c }

// Align sets the column's alignment.
func (c *Column) Align(align Align) *Column { c.align = align; return c }

// Badge renders the value as a badge.
func (c *Column) Badge() *Column { c.badge = true; return c }

// Format is the column's display format hint.
func (c *Column) Format(format string) *Column { c.format = format; return c }

func (c *Column) value() any {
	o := newObject()
	o.set("field", c.field)
	if c.label != "" {
		o.set("label", c.label)
	}
	if c.sortable {
		o.set("sortable", true)
	}
	if c.align != "" {
		o.set("align", string(c.align))
	}
	if c.badge {
		o.set("badge", true)
	}
	if c.format != "" {
		o.set("format", c.format)
	}
	if len(o.keys) == 1 {
		return c.field
	}
	return o
}

// CardView overrides the generated card.
type CardView struct {
	title    string
	subtitle string
	body     []string
}

// Card starts (or restarts) the card override.
func (v *Views) Card() *CardView {
	v.card = &CardView{}
	return v.card
}

// Title is the field shown as the card title.
func (c *CardView) Title(field string) *CardView { c.title = field; return c }

// Subtitle is the field shown as the card subtitle; dotted paths allowed.
func (c *CardView) Subtitle(field string) *CardView { c.subtitle = field; return c }

// Body lists the fields shown in the card body.
func (c *CardView) Body(fields ...string) *CardView {
	c.body = append([]string{}, fields...)
	return c
}

func (v *Views) toObject() *object {
	o := newObject()
	if v.form != nil {
		f := newObject()
		if v.form.fields != nil {
			f.set("fields", v.form.fields)
		}
		if v.form.layout != "" {
			f.set("layout", string(v.form.layout))
		}
		o.set("form", f)
	}
	if v.table != nil {
		t := newObject()
		if v.table.hasColumns {
			cols := make([]any, len(v.table.columns))
			for i, c := range v.table.columns {
				if c == nil {
					failAt(-1, "Table columns: a nil *Column was passed; use gudo.Col(\"field\").")
				}
				cols[i] = c.value()
			}
			t.set("columns", cols)
		}
		if v.table.hasSearch {
			t.set("search", v.table.search)
		}
		if v.table.defaultSort != "" {
			t.set("defaultSort", v.table.defaultSort)
		}
		if v.table.pageSize != 0 {
			t.set("pageSize", v.table.pageSize)
		}
		o.set("table", t)
	}
	if v.card != nil {
		c := newObject()
		if v.card.title != "" {
			c.set("title", v.card.title)
		}
		if v.card.subtitle != "" {
			c.set("subtitle", v.card.subtitle)
		}
		if v.card.body != nil {
			c.set("body", v.card.body)
		}
		o.set("card", c)
	}
	return o
}
