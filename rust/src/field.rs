//! One field declaration: a primitive type plus facts, set with chained
//! calls on the `&mut Field` that a [`Blueprint`](crate::Blueprint) type
//! method returns.

use crate::json::{Json, Number};

/// The UDO v1 primitive types (`$defs.primitiveType`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Type {
    String,
    Text,
    LongText,
    MediumText,
    Integer,
    BigInteger,
    TinyInteger,
    UnsignedInteger,
    UnsignedTinyInteger,
    SmallInteger,
    UnsignedSmallInteger,
    UnsignedBigInteger,
    Decimal,
    Float,
    Double,
    Boolean,
    Date,
    DateTime,
    Timestamp,
    Time,
    Json,
    Uuid,
    ForeignId,
    Binary,
}

impl Type {
    /// The schema spelling, e.g. `unsignedTinyInteger`.
    pub fn as_str(self) -> &'static str {
        match self {
            Type::String => "string",
            Type::Text => "text",
            Type::LongText => "longText",
            Type::MediumText => "mediumText",
            Type::Integer => "integer",
            Type::BigInteger => "bigInteger",
            Type::TinyInteger => "tinyInteger",
            Type::UnsignedInteger => "unsignedInteger",
            Type::UnsignedTinyInteger => "unsignedTinyInteger",
            Type::SmallInteger => "smallInteger",
            Type::UnsignedSmallInteger => "unsignedSmallInteger",
            Type::UnsignedBigInteger => "unsignedBigInteger",
            Type::Decimal => "decimal",
            Type::Float => "float",
            Type::Double => "double",
            Type::Boolean => "boolean",
            Type::Date => "date",
            Type::DateTime => "dateTime",
            Type::Timestamp => "timestamp",
            Type::Time => "time",
            Type::Json => "json",
            Type::Uuid => "uuid",
            Type::ForeignId => "foreignId",
            Type::Binary => "binary",
        }
    }
}

/// Foreign key `onDelete` behaviour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OnDelete {
    Cascade,
    Restrict,
    SetNull,
    NoAction,
}

impl OnDelete {
    pub fn as_str(self) -> &'static str {
        match self {
            OnDelete::Cascade => "cascade",
            OnDelete::Restrict => "restrict",
            OnDelete::SetNull => "set null",
            OnDelete::NoAction => "no action",
        }
    }
}

/// A scalar default value: string, number, boolean or null.
#[derive(Clone, Debug, PartialEq)]
pub enum Scalar {
    Null,
    Bool(bool),
    Num(Number),
    Str(String),
}

impl Scalar {
    fn to_json(&self) -> Json {
        match self {
            Scalar::Null => Json::Null,
            Scalar::Bool(b) => Json::Bool(*b),
            Scalar::Num(n) => Json::Num(*n),
            Scalar::Str(s) => Json::Str(s.clone()),
        }
    }
}

/// An enum member: a string or a number.
#[derive(Clone, Debug, PartialEq)]
pub enum EnumValue {
    Num(Number),
    Str(String),
}

macro_rules! scalar_from {
    ($($t:ty),*) => {$(
        impl From<$t> for Scalar {
            fn from(n: $t) -> Self { Scalar::Num(n.into()) }
        }
        impl From<$t> for EnumValue {
            fn from(n: $t) -> Self { EnumValue::Num(n.into()) }
        }
    )*};
}
scalar_from!(i8, i16, i32, i64, u8, u16, u32, u64, isize, usize, f32, f64);

impl From<bool> for Scalar {
    fn from(b: bool) -> Self {
        Scalar::Bool(b)
    }
}
impl From<&str> for Scalar {
    fn from(s: &str) -> Self {
        Scalar::Str(s.to_string())
    }
}
impl From<String> for Scalar {
    fn from(s: String) -> Self {
        Scalar::Str(s)
    }
}
impl From<&str> for EnumValue {
    fn from(s: &str) -> Self {
        EnumValue::Str(s.to_string())
    }
}
impl From<String> for EnumValue {
    fn from(s: String) -> Self {
        EnumValue::Str(s)
    }
}

/// An enum's values as JSON.
pub(crate) fn enum_json(values: &[EnumValue]) -> Json {
    Json::Arr(
        values
            .iter()
            .map(|v| match v {
                EnumValue::Num(n) => Json::Num(*n),
                EnumValue::Str(s) => Json::Str(s.clone()),
            })
            .collect(),
    )
}

pub(crate) fn strings<I, S>(items: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    items.into_iter().map(Into::into).collect()
}

/// A field under construction. Every setter returns `&mut Self` so a
/// declaration reads like a migration column:
/// `t.string("title").required().max(255);`
#[derive(Clone, Debug)]
pub struct Field {
    ty: Type,
    format: Option<String>,
    required: bool,
    nullable: bool,
    unique: bool,
    index: bool,
    default: Option<Scalar>,
    max: Option<Number>,
    min: Option<Number>,
    length: Option<i64>,
    precision: Option<i64>,
    scale: Option<i64>,
    values: Option<Vec<EnumValue>>,
    references: Option<String>,
    on_delete: Option<OnDelete>,
    display_field: Option<String>,
    label: Option<String>,
    hidden: bool,
    cast: Option<String>,
    belongs_to: Option<Option<String>>,
    not_in_resource: bool,
    renamed_from: Option<String>,
    backend_rules: Vec<String>,
    frontend_rules: Vec<String>,
    skip_backend: Vec<String>,
    skip_frontend: Vec<String>,
    widget: Option<String>,
    help: Option<String>,
    placeholder: Option<String>,
    display_format: Option<String>,
}

impl Field {
    pub fn new(ty: Type) -> Self {
        Field {
            ty,
            format: None,
            required: false,
            nullable: false,
            unique: false,
            index: false,
            default: None,
            max: None,
            min: None,
            length: None,
            precision: None,
            scale: None,
            values: None,
            references: None,
            on_delete: None,
            display_field: None,
            label: None,
            hidden: false,
            cast: None,
            belongs_to: None,
            not_in_resource: false,
            renamed_from: None,
            backend_rules: Vec::new(),
            frontend_rules: Vec::new(),
            skip_backend: Vec::new(),
            skip_frontend: Vec::new(),
            widget: None,
            help: None,
            placeholder: None,
            display_format: None,
        }
    }

    /// Semantic flavour, e.g. `"email"`, `"slug"`, `"markdown"`.
    pub fn format(&mut self, format: &str) -> &mut Self {
        self.format = Some(format.into());
        self
    }

    pub fn required(&mut self) -> &mut Self {
        self.required = true;
        self
    }

    pub fn nullable(&mut self) -> &mut Self {
        self.nullable = true;
        self
    }

    /// Unique constraint and index on this column.
    pub fn unique(&mut self) -> &mut Self {
        self.unique = true;
        self
    }

    /// Single-column non-unique index.
    pub fn index(&mut self) -> &mut Self {
        self.index = true;
        self
    }

    /// Default value: `.default("draft")`, `.default(0)`, `.default(false)`.
    pub fn default(&mut self, value: impl Into<Scalar>) -> &mut Self {
        self.default = Some(value.into());
        self
    }

    /// An explicit `"default": null`.
    pub fn default_null(&mut self) -> &mut Self {
        self.default = Some(Scalar::Null);
        self
    }

    /// Strings: maximum length. Numbers: maximum value.
    pub fn max(&mut self, max: impl Into<Number>) -> &mut Self {
        self.max = Some(max.into());
        self
    }

    /// Strings: minimum length. Numbers: minimum value.
    pub fn min(&mut self, min: impl Into<Number>) -> &mut Self {
        self.min = Some(min.into());
        self
    }

    /// Exact length, e.g. `char(N)`.
    pub fn length(&mut self, length: i64) -> &mut Self {
        self.length = Some(length);
        self
    }

    pub fn precision(&mut self, precision: i64) -> &mut Self {
        self.precision = Some(precision);
        self
    }

    pub fn scale(&mut self, scale: i64) -> &mut Self {
        self.scale = Some(scale);
        self
    }

    /// Enum members: `.values(["draft", "live"])`.
    pub fn values<I, V>(&mut self, values: I) -> &mut Self
    where
        I: IntoIterator<Item = V>,
        V: Into<EnumValue>,
    {
        self.values = Some(values.into_iter().map(Into::into).collect());
        self
    }

    /// For a foreign id: the `"table.column"` it points at (implies belongsTo).
    pub fn references(&mut self, table_dot_column: &str) -> &mut Self {
        self.references = Some(table_dot_column.into());
        self
    }

    pub fn on_delete(&mut self, behaviour: OnDelete) -> &mut Self {
        self.on_delete = Some(behaviour);
        self
    }

    pub fn cascade_on_delete(&mut self) -> &mut Self {
        self.on_delete(OnDelete::Cascade)
    }

    pub fn restrict_on_delete(&mut self) -> &mut Self {
        self.on_delete(OnDelete::Restrict)
    }

    pub fn null_on_delete(&mut self) -> &mut Self {
        self.on_delete(OnDelete::SetNull)
    }

    pub fn no_action_on_delete(&mut self) -> &mut Self {
        self.on_delete(OnDelete::NoAction)
    }

    /// For a foreign id: the related row's field shown in pickers.
    pub fn display_field(&mut self, field: &str) -> &mut Self {
        self.display_field = Some(field.into());
        self
    }

    /// Translation key override for the label.
    pub fn label(&mut self, translation_key: &str) -> &mut Self {
        self.label = Some(translation_key.into());
        self
    }

    /// Left out of API serialisation and the read Shape; still writable.
    pub fn hidden(&mut self) -> &mut Self {
        self.hidden = true;
        self
    }

    /// Override the inferred Eloquent cast, e.g. `"hashed"`.
    pub fn cast(&mut self, cast: &str) -> &mut Self {
        self.cast = Some(cast.into());
        self
    }

    /// foreignId only: names the belongsTo relation this key implies, for a key whose name does not
    /// give it (`reviewed_by` -> `"reviewer"`). The default is the key without `_id`, in camelCase.
    pub fn belongs_to(&mut self, name: &str) -> &mut Self {
        self.belongs_to = Some(Some(name.into()));
        self
    }

    /// foreignId only: the key implies no relation at all (`"belongsTo": false`).
    pub fn no_belongs_to(&mut self) -> &mut Self {
        self.belongs_to = Some(None);
        self
    }

    /// Left out of the API resource, though it still appears where the row is serialised whole (a
    /// loaded relation). Unlike `hidden`, it is not in Laravel's `$hidden`.
    pub fn not_in_resource(&mut self) -> &mut Self {
        self.not_in_resource = true;
        self
    }

    /// The field's previous name, so `udo migrate` renames the column.
    pub fn renamed_from(&mut self, previous_name: &str) -> &mut Self {
        self.renamed_from = Some(previous_name.into());
        self
    }

    /// Extra backend (Laravel) rules: `validation.backend`.
    pub fn backend_rules<I, S>(&mut self, rules: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.backend_rules.extend(strings(rules));
        self
    }

    /// Extra frontend rules: `validation.frontend`.
    pub fn frontend_rules<I, S>(&mut self, rules: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.frontend_rules.extend(strings(rules));
        self
    }

    /// Drop shared rules on the backend only: `validation.skip.backend`.
    pub fn skip_backend<I, S>(&mut self, rules: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.skip_backend.extend(strings(rules));
        self
    }

    /// Drop shared rules on the frontend only: `validation.skip.frontend`.
    pub fn skip_frontend<I, S>(&mut self, rules: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.skip_frontend.extend(strings(rules));
        self
    }

    /// `ui.widget`, e.g. `"textarea"`.
    pub fn widget(&mut self, widget: &str) -> &mut Self {
        self.widget = Some(widget.into());
        self
    }

    /// `ui.help` translation key.
    pub fn help(&mut self, translation_key: &str) -> &mut Self {
        self.help = Some(translation_key.into());
        self
    }

    /// `ui.placeholder` translation key.
    pub fn placeholder(&mut self, translation_key: &str) -> &mut Self {
        self.placeholder = Some(translation_key.into());
        self
    }

    /// `ui.format` display hint, e.g. `"currency:USD"`.
    pub fn display_format(&mut self, format: &str) -> &mut Self {
        self.display_format = Some(format.into());
        self
    }

    pub(crate) fn to_json(&self) -> Json {
        let mut out = Json::object();
        out.set("type", Json::Str(self.ty.as_str().into()));
        let opt_str = |out: &mut Json, key: &str, v: &Option<String>| {
            if let Some(v) = v {
                out.set(key, Json::Str(v.clone()));
            }
        };
        let flag = |out: &mut Json, key: &str, on: bool| {
            if on {
                out.set(key, Json::Bool(true));
            }
        };
        opt_str(&mut out, "format", &self.format);
        flag(&mut out, "required", self.required);
        flag(&mut out, "nullable", self.nullable);
        flag(&mut out, "unique", self.unique);
        flag(&mut out, "index", self.index);
        if let Some(d) = &self.default {
            out.set("default", d.to_json());
        }
        if let Some(n) = self.max {
            out.set("max", Json::Num(n));
        }
        if let Some(n) = self.min {
            out.set("min", Json::Num(n));
        }
        for (key, v) in [("length", self.length), ("precision", self.precision), ("scale", self.scale)] {
            if let Some(v) = v {
                out.set(key, Json::Num(Number::Int(v)));
            }
        }
        if let Some(values) = &self.values {
            out.set(
                "values",
                Json::Arr(
                    values
                        .iter()
                        .map(|v| match v {
                            EnumValue::Num(n) => Json::Num(*n),
                            EnumValue::Str(s) => Json::Str(s.clone()),
                        })
                        .collect(),
                ),
            );
        }
        opt_str(&mut out, "references", &self.references);
        if let Some(b) = self.on_delete {
            out.set("onDelete", Json::Str(b.as_str().into()));
        }
        opt_str(&mut out, "displayField", &self.display_field);
        opt_str(&mut out, "label", &self.label);
        flag(&mut out, "hidden", self.hidden);
        opt_str(&mut out, "cast", &self.cast);
        match &self.belongs_to {
            Some(Some(name)) => out.set("belongsTo", Json::Str(name.clone())),
            Some(None) => out.set("belongsTo", Json::Bool(false)),
            None => {}
        }
        if self.not_in_resource {
            out.set("inResource", Json::Bool(false));
        }
        opt_str(&mut out, "renamedFrom", &self.renamed_from);

        let mut validation = Json::object();
        if !self.backend_rules.is_empty() {
            validation.set("backend", Json::strings(&self.backend_rules));
        }
        if !self.frontend_rules.is_empty() {
            validation.set("frontend", Json::strings(&self.frontend_rules));
        }
        let mut skip = Json::object();
        if !self.skip_backend.is_empty() {
            skip.set("backend", Json::strings(&self.skip_backend));
        }
        if !self.skip_frontend.is_empty() {
            skip.set("frontend", Json::strings(&self.skip_frontend));
        }
        if !skip.is_empty_object() {
            validation.set("skip", skip);
        }
        if !validation.is_empty_object() {
            out.set("validation", validation);
        }

        let mut ui = Json::object();
        opt_str(&mut ui, "widget", &self.widget);
        opt_str(&mut ui, "help", &self.help);
        opt_str(&mut ui, "placeholder", &self.placeholder);
        opt_str(&mut ui, "format", &self.display_format);
        if !ui.is_empty_object() {
            out.set("ui", ui);
        }
        out
    }
}
