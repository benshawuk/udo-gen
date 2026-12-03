//! A tiny JSON writer. Objects keep their keys in insertion order, which is
//! the order the runtime declares them, so the output reads like PUDO's.

use std::fmt::Write;

/// A JSON number: integers stay integers, floats use Rust's shortest
/// round-trip formatting.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Number {
    Int(i64),
    Float(f64),
}

macro_rules! number_from_int {
    ($($t:ty),*) => {$(
        impl From<$t> for Number {
            fn from(n: $t) -> Self {
                Number::Int(n as i64)
            }
        }
    )*};
}
number_from_int!(i8, i16, i32, i64, u8, u16, u32);

macro_rules! number_from_wide {
    ($($t:ty),*) => {$(
        impl From<$t> for Number {
            fn from(n: $t) -> Self {
                match i64::try_from(n) {
                    Ok(i) => Number::Int(i),
                    Err(_) => Number::Float(n as f64),
                }
            }
        }
    )*};
}
number_from_wide!(u64, isize, usize);

impl From<f64> for Number {
    fn from(n: f64) -> Self {
        Number::Float(n)
    }
}

impl From<f32> for Number {
    fn from(n: f32) -> Self {
        Number::Float(n as f64)
    }
}

/// An in-memory JSON value.
#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(Number),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    /// An empty object, ready for [`Json::set`].
    pub fn object() -> Self {
        Json::Obj(Vec::new())
    }

    /// Append `key` to an object. Panics on a non-object (a runtime bug).
    pub fn set(&mut self, key: &str, value: Json) {
        match self {
            Json::Obj(entries) => entries.push((key.to_string(), value)),
            _ => panic!("rudo: Json::set on a non-object"),
        }
    }

    pub fn is_empty_object(&self) -> bool {
        matches!(self, Json::Obj(entries) if entries.is_empty())
    }

    pub fn strings<S: AsRef<str>>(items: &[S]) -> Json {
        Json::Arr(items.iter().map(|s| Json::Str(s.as_ref().to_string())).collect())
    }

    /// Compact JSON text. Fails only on a non-finite float.
    pub fn to_string_checked(&self) -> Result<String, String> {
        let mut out = String::new();
        self.write(&mut out)?;
        Ok(out)
    }

    fn write(&self, out: &mut String) -> Result<(), String> {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(Number::Int(i)) => {
                let _ = write!(out, "{}", i);
            }
            Json::Num(Number::Float(f)) => {
                if !f.is_finite() {
                    return Err(format!("{} cannot be written as a JSON number", f));
                }
                // Display gives the shortest string that round-trips, and
                // never uses exponent notation, so it is always valid JSON.
                let _ = write!(out, "{}", f);
            }
            Json::Str(s) => write_string(out, s),
            Json::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out)?;
                }
                out.push(']');
            }
            Json::Obj(entries) => {
                out.push('{');
                for (i, (key, value)) in entries.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_string(out, key);
                    out.push(':');
                    value.write(out)?;
                }
                out.push('}');
            }
        }
        Ok(())
    }
}

fn write_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 || c == '\u{2028}' || c == '\u{2029}' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_and_orders() {
        let mut o = Json::object();
        o.set("b", Json::Str("a\"b\\c\n\u{1}é".into()));
        o.set("a", Json::Arr(vec![Json::Num(Number::Int(-3)), Json::Num(Number::Float(0.5)), Json::Null, Json::Bool(true)]));
        assert_eq!(o.to_string_checked().unwrap(), r#"{"b":"a\"b\\c\n\u0001é","a":[-3,0.5,null,true]}"#);
    }

    #[test]
    fn floats_round_trip_without_exponent() {
        assert_eq!(Json::Num(Number::Float(1e21)).to_string_checked().unwrap(), "1000000000000000000000");
        assert_eq!(Json::Num(Number::Float(2.0)).to_string_checked().unwrap(), "2");
        assert!(Json::Num(Number::Float(f64::NAN)).to_string_checked().is_err());
    }
}
