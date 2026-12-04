//! Field declarations and composite indexes for one resource.

use crate::field::{strings, Field, Type};
use crate::json::Json;

/// A composite index, returned by [`Blueprint::index`] and
/// [`Blueprint::unique`] so it can be named.
#[derive(Clone, Debug)]
pub struct Index {
    columns: Vec<String>,
    unique: bool,
    name: Option<String>,
}

impl Index {
    /// A custom index name; derived by the generators if omitted.
    pub fn name(&mut self, name: &str) -> &mut Self {
        self.name = Some(name.into());
        self
    }

    fn to_json(&self) -> Json {
        let mut out = Json::object();
        out.set("columns", Json::strings(&self.columns));
        if self.unique {
            out.set("unique", Json::Bool(true));
        }
        if let Some(name) = &self.name {
            out.set("name", Json::Str(name.clone()));
        }
        out
    }
}

/// A group of nullable columns of which at most one holds a value, returned
/// by [`Blueprint::exclusive`]. The factories fill the first and leave the
/// others null.
#[derive(Clone, Debug)]
pub struct Exclusive {
    columns: Vec<String>,
    required: bool,
}

impl Exclusive {
    /// Exactly one of the columns holds a value, not at most one.
    pub fn required(&mut self) -> &mut Self {
        self.required = true;
        self
    }

    fn to_json(&self) -> Json {
        let mut out = Json::object();
        out.set("columns", Json::strings(&self.columns));
        if self.required {
            out.set("required", Json::Bool(true));
        }
        out
    }
}

/// Collects the fields (in declaration order) and composite indexes. One
/// method per UDO primitive, named in snake_case: `t.unsigned_tiny_integer(..)`
/// declares `"type": "unsignedTinyInteger"`.
#[derive(Clone, Debug, Default)]
pub struct Blueprint {
    fields: Vec<(String, Field)>,
    indexes: Vec<Index>,
    exclusive: Vec<Exclusive>,
}

macro_rules! type_methods {
    ($($(#[$doc:meta])* $method:ident => $ty:ident),* $(,)?) => {$(
        $(#[$doc])*
        #[track_caller]
        pub fn $method(&mut self, name: &str) -> &mut Field {
            self.field(name, Type::$ty)
        }
    )*};
}

impl Blueprint {
    pub fn new() -> Self {
        Self::default()
    }

    /// Declare a field of any type. Panics if `name` is already declared.
    #[track_caller]
    pub fn field(&mut self, name: &str, ty: Type) -> &mut Field {
        if self.fields.iter().any(|(n, _)| n == name) {
            panic!("Field '{}' is declared twice.", name);
        }
        self.fields.push((name.to_string(), Field::new(ty)));
        &mut self.fields.last_mut().expect("just pushed").1
    }

    type_methods! {
        string => String,
        text => Text,
        long_text => LongText,
        medium_text => MediumText,
        integer => Integer,
        big_integer => BigInteger,
        tiny_integer => TinyInteger,
        unsigned_integer => UnsignedInteger,
        unsigned_tiny_integer => UnsignedTinyInteger,
        small_integer => SmallInteger,
        unsigned_small_integer => UnsignedSmallInteger,
        unsigned_big_integer => UnsignedBigInteger,
        /// Set the size with `.precision(10).scale(2)`.
        decimal => Decimal,
        float => Float,
        double => Double,
        boolean => Boolean,
        date => Date,
        date_time => DateTime,
        timestamp => Timestamp,
        time => Time,
        json => Json,
        uuid => Uuid,
        /// Pair with `.references("table.column")`.
        foreign_id => ForeignId,
        binary => Binary,
    }

    /// Enum convenience: a string field limited to `values`.
    #[track_caller]
    pub fn enumeration<I, V>(&mut self, name: &str, values: I) -> &mut Field
    where
        I: IntoIterator<Item = V>,
        V: Into<crate::field::EnumValue>,
    {
        self.field(name, Type::String).values(values)
    }

    /// Composite non-unique index (two or more columns). Single-column
    /// indexes belong on the field: `.index()` or `.unique()`.
    #[track_caller]
    pub fn index<I, S>(&mut self, columns: I) -> &mut Index
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.add_index(strings(columns), false)
    }

    /// Composite unique index (two or more columns).
    #[track_caller]
    pub fn unique<I, S>(&mut self, columns: I) -> &mut Index
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.add_index(strings(columns), true)
    }

    #[track_caller]
    fn add_index(&mut self, columns: Vec<String>, unique: bool) -> &mut Index {
        if columns.len() < 2 {
            panic!(
                "Composite indexes need at least 2 columns; use .index() or .unique() on the field for single columns."
            );
        }
        self.indexes.push(Index { columns, unique, name: None });
        self.indexes.last_mut().expect("just pushed")
    }

    /// Nullable columns of which at most one holds a value (two or more),
    /// such as a start instant or a start day.
    #[track_caller]
    pub fn exclusive<I, S>(&mut self, columns: I) -> &mut Exclusive
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let columns = strings(columns);
        if columns.len() < 2 {
            panic!("An exclusive group needs at least 2 columns.");
        }
        self.exclusive.push(Exclusive { columns, required: false });
        self.exclusive.last_mut().expect("just pushed")
    }

    pub(crate) fn exclusive_json(&self) -> Option<Json> {
        if self.exclusive.is_empty() {
            None
        } else {
            Some(Json::Arr(self.exclusive.iter().map(Exclusive::to_json).collect()))
        }
    }

    pub(crate) fn fields_json(&self) -> Json {
        Json::Obj(self.fields.iter().map(|(n, f)| (n.clone(), f.to_json())).collect())
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.fields.is_empty()
    }

    pub(crate) fn indexes_json(&self) -> Option<Json> {
        if self.indexes.is_empty() {
            None
        } else {
            Some(Json::Arr(self.indexes.iter().map(Index::to_json).collect()))
        }
    }
}
