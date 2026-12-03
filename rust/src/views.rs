//! Optional form, table and card view overrides. Declare a view only to
//! override the default (all fields, in declared order).

use crate::field::strings;
use crate::json::{Json, Number};

/// Form layout.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layout {
    SingleColumn,
    TwoColumn,
}

impl Layout {
    pub fn as_str(self) -> &'static str {
        match self {
            Layout::SingleColumn => "single-column",
            Layout::TwoColumn => "two-column",
        }
    }
}

/// Table column alignment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Center,
    Right,
}

impl Align {
    pub fn as_str(self) -> &'static str {
        match self {
            Align::Left => "left",
            Align::Center => "center",
            Align::Right => "right",
        }
    }
}

/// A table column. A plain `&str` converts to the string shorthand
/// (`"author.name"`); [`col`] builds the object form.
#[derive(Clone, Debug)]
pub struct Column {
    field: String,
    shorthand: bool,
    label: Option<String>,
    sortable: bool,
    align: Option<Align>,
    badge: bool,
    format: Option<String>,
}

/// The object form of a table column: `col("title").sortable()`.
pub fn col(field: &str) -> Column {
    Column {
        field: field.into(),
        shorthand: false,
        label: None,
        sortable: false,
        align: None,
        badge: false,
        format: None,
    }
}

impl From<&str> for Column {
    fn from(field: &str) -> Self {
        Column { shorthand: true, ..col(field) }
    }
}

impl Column {
    /// Translation key override.
    pub fn label(mut self, translation_key: &str) -> Self {
        self.label = Some(translation_key.into());
        self
    }

    pub fn sortable(mut self) -> Self {
        self.sortable = true;
        self
    }

    pub fn align(mut self, align: Align) -> Self {
        self.align = Some(align);
        self
    }

    pub fn badge(mut self) -> Self {
        self.badge = true;
        self
    }

    pub fn format(mut self, format: &str) -> Self {
        self.format = Some(format.into());
        self
    }

    fn to_json(&self) -> Json {
        if self.shorthand {
            return Json::Str(self.field.clone());
        }
        let mut out = Json::object();
        out.set("field", Json::Str(self.field.clone()));
        if let Some(l) = &self.label {
            out.set("label", Json::Str(l.clone()));
        }
        if self.sortable {
            out.set("sortable", Json::Bool(true));
        }
        if let Some(a) = self.align {
            out.set("align", Json::Str(a.as_str().into()));
        }
        if self.badge {
            out.set("badge", Json::Bool(true));
        }
        if let Some(f) = &self.format {
            out.set("format", Json::Str(f.clone()));
        }
        out
    }
}

/// `views.form`.
#[derive(Clone, Debug, Default)]
pub struct FormView {
    fields: Option<Vec<String>>,
    layout: Option<Layout>,
}

impl FormView {
    /// Field names in form order; fields left out are not on the form.
    pub fn fields<I, S>(&mut self, fields: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.fields = Some(strings(fields));
        self
    }

    pub fn layout(&mut self, layout: Layout) -> &mut Self {
        self.layout = Some(layout);
        self
    }

    fn to_json(&self) -> Json {
        let mut out = Json::object();
        if let Some(f) = &self.fields {
            out.set("fields", Json::strings(f));
        }
        if let Some(l) = self.layout {
            out.set("layout", Json::Str(l.as_str().into()));
        }
        out
    }
}

/// `views.table`.
#[derive(Clone, Debug, Default)]
pub struct TableView {
    columns: Option<Vec<Column>>,
    search: Option<Vec<String>>,
    default_sort: Option<String>,
    page_size: Option<i64>,
}

impl TableView {
    /// Append one column: `.column("author.name")` or `.column(col("title").sortable())`.
    pub fn column(&mut self, column: impl Into<Column>) -> &mut Self {
        self.columns.get_or_insert_with(Vec::new).push(column.into());
        self
    }

    /// Append several columns of one kind, e.g. `.columns(["title", "status"])`.
    pub fn columns<I, C>(&mut self, columns: I) -> &mut Self
    where
        I: IntoIterator<Item = C>,
        C: Into<Column>,
    {
        self.columns.get_or_insert_with(Vec::new).extend(columns.into_iter().map(Into::into));
        self
    }

    pub fn search<I, S>(&mut self, fields: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.search = Some(strings(fields));
        self
    }

    /// Leading `-` sorts descending.
    pub fn default_sort(&mut self, sort: &str) -> &mut Self {
        self.default_sort = Some(sort.into());
        self
    }

    pub fn page_size(&mut self, size: i64) -> &mut Self {
        self.page_size = Some(size);
        self
    }

    fn to_json(&self) -> Json {
        let mut out = Json::object();
        if let Some(c) = &self.columns {
            out.set("columns", Json::Arr(c.iter().map(Column::to_json).collect()));
        }
        if let Some(s) = &self.search {
            out.set("search", Json::strings(s));
        }
        if let Some(s) = &self.default_sort {
            out.set("defaultSort", Json::Str(s.clone()));
        }
        if let Some(n) = self.page_size {
            out.set("pageSize", Json::Num(Number::Int(n)));
        }
        out
    }
}

/// `views.card`.
#[derive(Clone, Debug, Default)]
pub struct CardView {
    title: Option<String>,
    subtitle: Option<String>,
    body: Option<Vec<String>>,
}

impl CardView {
    pub fn title(&mut self, field: &str) -> &mut Self {
        self.title = Some(field.into());
        self
    }

    /// Dotted paths allowed, e.g. `"author.name"`.
    pub fn subtitle(&mut self, field: &str) -> &mut Self {
        self.subtitle = Some(field.into());
        self
    }

    pub fn body<I, S>(&mut self, fields: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.body = Some(strings(fields));
        self
    }

    fn to_json(&self) -> Json {
        let mut out = Json::object();
        if let Some(t) = &self.title {
            out.set("title", Json::Str(t.clone()));
        }
        if let Some(s) = &self.subtitle {
            out.set("subtitle", Json::Str(s.clone()));
        }
        if let Some(b) = &self.body {
            out.set("body", Json::strings(b));
        }
        out
    }
}

/// Collects the view overrides. Each accessor creates its view on first use.
#[derive(Clone, Debug, Default)]
pub struct Views {
    form: Option<FormView>,
    table: Option<TableView>,
    card: Option<CardView>,
}

impl Views {
    pub fn form(&mut self) -> &mut FormView {
        self.form.get_or_insert_with(FormView::default)
    }

    pub fn table(&mut self) -> &mut TableView {
        self.table.get_or_insert_with(TableView::default)
    }

    pub fn card(&mut self) -> &mut CardView {
        self.card.get_or_insert_with(CardView::default)
    }

    pub(crate) fn to_json(&self) -> Option<Json> {
        let mut out = Json::object();
        if let Some(f) = &self.form {
            out.set("form", f.to_json());
        }
        if let Some(t) = &self.table {
            out.set("table", t.to_json());
        }
        if let Some(c) = &self.card {
            out.set("card", c.to_json());
        }
        if out.is_empty_object() {
            None
        } else {
            Some(out)
        }
    }
}
