//! The type of a value the API sends that is not a column: a resource field,
//! or any part of one.

use crate::field::{enum_json, EnumValue, Type};
use crate::json::Json;

#[derive(Clone, Debug, PartialEq)]
enum Kind {
    Scalar(Type),
    List(Box<Value>),
    Object(Vec<(String, Value)>),
}

/// A value type: a scalar (any [`Type`] but `ForeignId`, optionally an enum),
/// a list or an object. A `Type` converts into one, so
/// `.resource_field("can_edit", Type::Boolean)` works as it reads:
///
/// ```
/// use rudo::prelude::*;
///
/// let watchers = Value::list(Value::object(|o| {
///     o.field("id", Type::Integer);
///     o.field("since_on", Type::Date);
/// }));
/// let plan = Value::enumeration(["free", "team"]).nullable();
/// # let _ = (watchers, plan);
/// ```
#[derive(Clone, Debug, PartialEq)]
pub struct Value {
    kind: Kind,
    nullable: bool,
    values: Option<Vec<EnumValue>>,
}

impl From<Type> for Value {
    fn from(ty: Type) -> Self {
        Value { kind: Kind::Scalar(ty), nullable: false, values: None }
    }
}

/// The keys of an object value, in the order they are sent.
#[derive(Clone, Debug, Default)]
pub struct ValueFields {
    fields: Vec<(String, Value)>,
}

impl ValueFields {
    /// Declare a key and its value type.
    #[track_caller]
    pub fn field(&mut self, name: &str, value: impl Into<Value>) -> &mut Self {
        if self.fields.iter().any(|(n, _)| n == name) {
            panic!("Object field '{}' is declared twice.", name);
        }
        let value = value.into();
        if let Err(message) = value.check() {
            panic!("Object field '{}': {}", name, message);
        }
        self.fields.push((name.into(), value));
        self
    }
}

impl Value {
    /// A list whose every item is `of`.
    pub fn list(of: impl Into<Value>) -> Value {
        Value { kind: Kind::List(Box::new(of.into())), nullable: false, values: None }
    }

    /// An object whose keys `declare` names, in the order they are sent. At least one.
    #[track_caller]
    pub fn object(declare: impl FnOnce(&mut ValueFields)) -> Value {
        let mut fields = ValueFields::default();
        declare(&mut fields);
        if fields.fields.is_empty() {
            panic!("Value::object declares no fields: an object value needs at least one.");
        }
        Value { kind: Kind::Object(fields.fields), nullable: false, values: None }
    }

    /// An enum: always one of these. Strings make it a `string`, whole numbers an `integer`,
    /// any other number a `float`; [`Value::values`] gives it another type.
    #[track_caller]
    pub fn enumeration<I, V>(values: I) -> Value
    where
        I: IntoIterator<Item = V>,
        V: Into<EnumValue>,
    {
        let values: Vec<EnumValue> = values.into_iter().map(Into::into).collect();
        let ty = if values.iter().any(|v| matches!(v, EnumValue::Str(_))) {
            Type::String
        } else if values.iter().all(|v| matches!(v, EnumValue::Num(crate::json::Number::Int(_)))) {
            Type::Integer
        } else {
            Type::Float
        };
        Value::from(ty).values(values)
    }

    /// Allow null as well as the declared type.
    pub fn nullable(mut self) -> Value {
        self.nullable = true;
        self
    }

    /// Make a scalar an enum: always one of these. A list or an object cannot be one.
    #[track_caller]
    pub fn values<I, V>(mut self, values: I) -> Value
    where
        I: IntoIterator<Item = V>,
        V: Into<EnumValue>,
    {
        if !matches!(self.kind, Kind::Scalar(_)) {
            panic!("values: only a scalar value can be an enum, not a list or an object.");
        }
        let values: Vec<EnumValue> = values.into_iter().map(Into::into).collect();
        if values.is_empty() {
            panic!("values: an enum needs at least one value.");
        }
        self.values = Some(values);
        self
    }

    /// Why this cannot be a value type, if it cannot: a foreign id is a column, never a value.
    pub(crate) fn check(&self) -> Result<(), String> {
        match &self.kind {
            Kind::Scalar(Type::ForeignId) => {
                Err("foreignId is a column type, not a value type: use Type::Integer.".into())
            }
            Kind::Scalar(_) => Ok(()),
            Kind::List(of) => of.check(),
            Kind::Object(fields) => fields.iter().try_for_each(|(_, v)| v.check()),
        }
    }

    pub(crate) fn to_json(&self) -> Json {
        let mut out = Json::object();
        match &self.kind {
            Kind::Scalar(ty) => out.set("type", Json::Str(ty.as_str().into())),
            Kind::List(of) => {
                out.set("type", Json::Str("list".into()));
                out.set("of", of.to_json());
            }
            Kind::Object(fields) => {
                out.set("type", Json::Str("object".into()));
                out.set("fields", Json::Obj(fields.iter().map(|(n, v)| (n.clone(), v.to_json())).collect()));
            }
        }
        if let Some(values) = &self.values {
            out.set("values", enum_json(values));
        }
        if self.nullable {
            out.set("nullable", Json::Bool(true));
        }
        out
    }
}

/// One computed accessor: [`Resource::append_with`](crate::Resource::append_with) takes it when
/// none of the shorthand `append` variants fits.
#[derive(Clone, Debug, PartialEq)]
pub struct Append {
    ty: Type,
    nullable: bool,
    values: Option<Vec<EnumValue>>,
    not_in_resource: bool,
}

impl Append {
    pub fn new(ty: Type) -> Self {
        Append { ty, nullable: false, values: None, not_in_resource: false }
    }

    pub fn nullable(mut self) -> Self {
        self.nullable = true;
        self
    }

    /// An enum: the accessor always returns one of these.
    #[track_caller]
    pub fn values<I, V>(mut self, values: I) -> Self
    where
        I: IntoIterator<Item = V>,
        V: Into<EnumValue>,
    {
        let values: Vec<EnumValue> = values.into_iter().map(Into::into).collect();
        if values.is_empty() {
            panic!("values: an enum needs at least one value.");
        }
        self.values = Some(values);
        self
    }

    /// Left out of the API resource; still in a loaded relation.
    pub fn not_in_resource(mut self) -> Self {
        self.not_in_resource = true;
        self
    }

    pub(crate) fn to_json(&self) -> Json {
        let mut a = Json::object();
        a.set("type", Json::Str(self.ty.as_str().into()));
        if self.nullable {
            a.set("nullable", Json::Bool(true));
        }
        if let Some(values) = &self.values {
            a.set("values", enum_json(values));
        }
        if self.not_in_resource {
            a.set("inResource", Json::Bool(false));
        }
        a
    }
}
