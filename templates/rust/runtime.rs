//! DO NOT EDIT. Written by udo-gen and rewritten on every `udo gen`.
//!
//! The runtime that the generated models, inputs, resources and handlers share: the encoders for
//! the udo-gen wire contract (docs/WIRE.md in udo-gen), the paginator envelope, the hand-off of
//! the current tenant to validation rules, and the few rules whose Laravel PHP behaviour the
//! framework's built-in rules do not match.

use laravel::db::sqlx::AssertSqlSafe;
use laravel::db::{AnyTransaction, Builder, Driver};
use laravel::hash::PasswordHash;
use laravel::http::{Middleware, Next};
use laravel::model::Model;
use laravel::numeric::Decimal;
use laravel::prelude::*;
use laravel::time::Timestamp;
use laravel::time::civil::{Date, Time};
use laravel::validation::{
    Field, InputValue, InvalidInput, RuleError, Sometimes, ValidatesRequest, ValidationError, ValidationRule,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

/// An instant as `YYYY-MM-DDTHH:MM:SS.ffffffZ`, in UTC, with exactly six fraction digits.
pub fn instant(value: &Timestamp) -> Value {
    Value::String(value.strftime("%Y-%m-%dT%H:%M:%S%.6fZ").to_string())
}

/// A calendar day as `YYYY-MM-DD`, with no time and no offset.
pub fn day(value: &Date) -> Value {
    Value::String(value.strftime("%Y-%m-%d").to_string())
}

/// A time of day as `HH:MM:SS`.
pub fn time(value: &Time) -> Value {
    Value::String(value.strftime("%H:%M:%S").to_string())
}

/// A decimal as a string with exactly `scale` places, rounded half away from zero.
pub fn decimal(value: &Decimal, scale: u32) -> Value {
    Value::String(decimal_text(&value.to_string(), scale))
}

/// A stored JSON value as PHP's `json_decode($value, true)` gives it back: every `{}` becomes
/// `[]`, and an object keyed `"0"`, `"1"`, ... in order becomes a list.
pub fn json(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(json).collect()),
        Value::Object(map) => {
            let is_list = map.keys().enumerate().all(|(index, key)| *key == index.to_string());
            if is_list {
                Value::Array(map.values().map(json).collect())
            } else {
                Value::Object(map.iter().map(|(key, value)| (key.clone(), json(value))).collect())
            }
        }
        other => other.clone(),
    }
}

/// An optional instant, or `null`.
pub fn optional_instant(value: &Option<Timestamp>) -> Value {
    optional(value, instant)
}

/// An optional calendar day, or `null`.
pub fn optional_day(value: &Option<Date>) -> Value {
    optional(value, day)
}

/// An optional time of day, or `null`.
pub fn optional_time(value: &Option<Time>) -> Value {
    optional(value, time)
}

/// An optional decimal at `scale` places, or `null`.
pub fn optional_decimal(value: &Option<Decimal>, scale: u32) -> Value {
    optional(value, |value| decimal(value, scale))
}

/// An optional stored JSON value, or `null`.
pub fn optional_json(value: &Option<Value>) -> Value {
    optional(value, json)
}

/// An optional JSON value held behind a wrapper (an `encrypted:array` column's `Encrypted<Value>`),
/// as [`json`] reads it, or `null`.
pub fn optional_decrypted_json<T: std::ops::Deref<Target = Value>>(value: &Option<T>) -> Value {
    optional(value, |value| json(value))
}

/// `encode` applied to a present value, or `null`.
pub fn optional<T>(value: &Option<T>, encode: impl Fn(&T) -> Value) -> Value {
    value.as_ref().map_or(Value::Null, encode)
}

/// Rounds plain or exponent decimal text to `scale` places, half away from zero, as Laravel's
/// `decimal:N` cast does.
pub fn decimal_text(text: &str, scale: u32) -> String {
    let text = text.trim();
    let (negative, unsigned) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.strip_prefix('+').unwrap_or(text)),
    };
    let (mantissa, exponent) = match unsigned.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i64>().unwrap_or(0)),
        None => (unsigned, 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let mut digits: Vec<u8> = whole
        .bytes()
        .chain(fraction.bytes())
        .map(|byte| byte.wrapping_sub(b'0'))
        .collect();
    // The value is `0.digits` times ten to the power of `point`.
    let mut point = i64::try_from(whole.len()).unwrap_or(0) + exponent;
    if point < 0 {
        let pad = usize::try_from(-point).unwrap_or(0);
        digits.splice(0..0, std::iter::repeat_n(0, pad));
        point = 0;
    }
    let scale = usize::try_from(scale).unwrap_or(0);
    let integer_digits = usize::try_from(point).unwrap_or(0);
    // The integer digits, `scale` fraction digits and one guard digit.
    digits.resize(integer_digits + scale + 1, 0);
    let guard = digits.pop().unwrap_or(0);
    if guard >= 5 {
        let mut carry = true;
        for digit in digits.iter_mut().rev() {
            *digit += 1;
            carry = *digit == 10;
            if carry {
                *digit = 0;
            } else {
                break;
            }
        }
        if carry {
            digits.insert(0, 1);
        }
    }
    let split = digits.len() - scale;
    let integer: String = digits[..split].iter().map(|digit| char::from(b'0' + digit)).collect();
    let integer = match integer.trim_start_matches('0') {
        "" => "0",
        trimmed => trimmed,
    };
    let fraction: String = digits[split..].iter().map(|digit| char::from(b'0' + digit)).collect();
    let sign = if negative && digits.iter().any(|digit| *digit != 0) {
        "-"
    } else {
        ""
    };
    if scale == 0 {
        format!("{sign}{integer}")
    } else {
        format!("{sign}{integer}.{fraction}")
    }
}

/// A model as a loaded relation reads it (docs/WIRE.md section 5.3), as Eloquent's `toArray()`
/// writes it: `id`, every column but the hidden ones, the timestamps, `deleted_at`, then the
/// appends. A generated model serialises through it (`#[serde(into = "...::RelatedForm")]`), so
/// `json!(model)` and a loaded relation are the related form. A hand-written model a relation
/// targets can do the same with its own `From`.
#[derive(Serialize)]
#[serde(transparent)]
pub struct RelatedForm(pub Map<String, Value>);

/// The rows of a loaded `belongsToMany`, each in its related form with a `pivot` object: the
/// parent's key under `own`, the row's own id under `other` (docs/WIRE.md section 5.3).
pub fn with_pivot<M: Serialize>(rows: &[M], own: &str, parent: u64, other: &str) -> Value {
    let rows = rows.iter().map(|row| {
        let mut value = json!(row);
        if let Value::Object(map) = &mut value {
            let id = map.get("id").cloned().unwrap_or(Value::Null);
            let mut pivot = Map::new();
            pivot.insert(own.to_owned(), json!(parent));
            pivot.insert(other.to_owned(), id);
            map.insert("pivot".to_owned(), Value::Object(pivot));
        }
        value
    });
    Value::Array(rows.collect())
}

/// The columns a pivot's `#[join_row]` struct adds to the pivot object after its two keys, each
/// as the wire writes it. udo-gen implements it for every join row it generates.
pub trait PivotColumns {
    fn pivot_columns(&self, data: &mut Map<String, Value>);
}

/// The rows of a loaded `belongsToMany` whose pivot has columns of its own, each in its related
/// form with a `pivot` object: the two keys as [`with_pivot`] writes them, then the join row's
/// columns (docs/WIRE.md section 5.3).
pub fn with_join_pivot<M: Serialize, J: PivotColumns>(
    rows: &[laravel::model::Joined<M, J>],
    own: &str,
    parent: u64,
    other: &str,
) -> Value {
    let rows = rows.iter().map(|row| {
        let mut value = json!(row.model);
        if let Value::Object(map) = &mut value {
            let id = map.get("id").cloned().unwrap_or(Value::Null);
            let mut pivot = Map::new();
            pivot.insert(own.to_owned(), json!(parent));
            pivot.insert(other.to_owned(), id);
            row.join.pivot_columns(&mut pivot);
            map.insert("pivot".to_owned(), Value::Object(pivot));
        }
        value
    });
    Value::Array(rows.collect())
}

/// A resource field's value as the wire writes it (docs/WIRE.md section 6), at any depth: a day
/// bare, an instant in UTC with six fraction digits, a list item by item, `None` as `null`. The
/// structs the resource declares for `object` values write their keys in declared order.
pub trait ToWire {
    fn to_wire(&self) -> Value;
}

impl ToWire for bool {
    fn to_wire(&self) -> Value {
        Value::Bool(*self)
    }
}

impl ToWire for i64 {
    fn to_wire(&self) -> Value {
        json!(self)
    }
}

impl ToWire for f64 {
    fn to_wire(&self) -> Value {
        json!(self)
    }
}

impl ToWire for String {
    fn to_wire(&self) -> Value {
        Value::String(self.clone())
    }
}

impl ToWire for Date {
    fn to_wire(&self) -> Value {
        day(self)
    }
}

impl ToWire for Timestamp {
    fn to_wire(&self) -> Value {
        instant(self)
    }
}

impl ToWire for Value {
    fn to_wire(&self) -> Value {
        self.clone()
    }
}

impl<T: ToWire> ToWire for Option<T> {
    fn to_wire(&self) -> Value {
        self.as_ref().map_or(Value::Null, ToWire::to_wire)
    }
}

impl<T: ToWire> ToWire for Vec<T> {
    fn to_wire(&self) -> Value {
        Value::Array(self.iter().map(ToWire::to_wire).collect())
    }
}

/// What a resource field hook answers until it is written: a 500 that names the field.
pub fn not_written(resource: &str, field: &str) -> laravel::Error {
    let message = format!("{resource}.{field} is not written yet: return its value from its resource field hook.");
    laravel::abort_with(500, message)
}

/// Serde helpers for a model's own `Serialize`, which is what a related object reads as: a `date`
/// as a bare day, instants as instants, decimals at their scale, JSON as PHP decodes it.
pub mod ser {
    use laravel::numeric::Decimal;
    use laravel::time::Timestamp;
    use laravel::time::civil::Date;
    use serde::{Serialize, Serializer};
    use serde_json::Value;

    pub fn instant<S: Serializer>(value: &Timestamp, serializer: S) -> Result<S::Ok, S::Error> {
        super::instant(value).serialize(serializer)
    }

    pub fn optional_instant<S: Serializer>(value: &Option<Timestamp>, serializer: S) -> Result<S::Ok, S::Error> {
        super::optional(value, super::instant).serialize(serializer)
    }

    pub fn day<S: Serializer>(value: &Date, serializer: S) -> Result<S::Ok, S::Error> {
        super::day(value).serialize(serializer)
    }

    pub fn optional_day<S: Serializer>(value: &Option<Date>, serializer: S) -> Result<S::Ok, S::Error> {
        super::optional(value, super::day).serialize(serializer)
    }

    pub fn decimal<const SCALE: u32, S: Serializer>(value: &Decimal, serializer: S) -> Result<S::Ok, S::Error> {
        super::decimal(value, SCALE).serialize(serializer)
    }

    pub fn optional_decimal<const SCALE: u32, S: Serializer>(
        value: &Option<Decimal>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        super::optional(value, |value| super::decimal(value, SCALE)).serialize(serializer)
    }

    pub fn json<S: Serializer>(value: &Value, serializer: S) -> Result<S::Ok, S::Error> {
        super::json(value).serialize(serializer)
    }

    pub fn optional_json<S: Serializer>(value: &Option<Value>, serializer: S) -> Result<S::Ok, S::Error> {
        super::optional(value, super::json).serialize(serializer)
    }
}

/// `{"data": resource}`.
pub fn wrap(resource: Map<String, Value>) -> Json<Value> {
    Json(json!({ "data": resource }))
}

/// `{"message": text}`, as a destroy answers.
pub fn message(text: &str) -> Json<Value> {
    Json(json!({ "message": text }))
}

/// The 404 every missing, soft-deleted, other tenant's and not-owned row answers.
pub fn not_found() -> laravel::Error {
    laravel::abort_with(404, "Not Found.")
}

/// The largest key a `bigint` column holds. A larger key names no row, and PostgreSQL would fail
/// to bind it as a `bigint` (a 500), so it reads as missing.
const MAX_KEY: u64 = i64::MAX.unsigned_abs();

/// The row key in route parameter `name`, or a 404 when it is not a decimal integer a `bigint`
/// key column can hold.
pub fn route_key(request: &Request, name: &str) -> laravel::Result<u64> {
    request
        .route(name)
        .filter(|key| !key.is_empty() && key.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|key| key.parse().ok())
        .filter(|key| *key <= MAX_KEY)
        .ok_or_else(not_found)
}

/// An integer key column's value, as the `u64` id the tenant and user hooks return.
pub trait OwnerKey {
    /// The id, or `None` for a NULL column or a negative value.
    fn owner_key(&self) -> Option<u64>;
}

macro_rules! owner_keys {
    ($($integer:ty),*) => { $(
        impl OwnerKey for $integer {
            fn owner_key(&self) -> Option<u64> {
                u64::try_from(*self).ok()
            }
        }
    )* };
}

owner_keys!(u8, u16, u32, u64, i8, i16, i32, i64);

impl<T: OwnerKey> OwnerKey for Option<T> {
    fn owner_key(&self) -> Option<u64> {
        self.as_ref().and_then(OwnerKey::owner_key)
    }
}

/// 404 unless the row's owner column holds the caller's id. A NULL owner belongs to nobody.
pub fn ensure_owned(owner: impl OwnerKey, user: Option<u64>) -> laravel::Result<()> {
    match (owner.owner_key(), user) {
        (Some(owner), Some(user)) if owner == user => Ok(()),
        _ => Err(not_found()),
    }
}

/// A hook's `u64` id as the type of the column that stores it, or a 500 when it does not fit.
pub fn column_key<T: TryFrom<u64>>(key: u64) -> laravel::Result<T> {
    T::try_from(key).map_err(|_| {
        let message = format!(
            "Id {key} does not fit the {} column that stores it.",
            std::any::type_name::<T>()
        );
        laravel::abort_with(500, message)
    })
}

/// The authenticated user's id an `ownedBy` resource needs, or a 401.
pub fn require_user(user: Option<u64>) -> laravel::Result<u64> {
    user.ok_or_else(|| laravel::abort_with(401, "Unauthenticated."))
}

/// The row offset of `page`, kept within what a `bigint` `OFFSET` takes; so far past the last
/// page, the page is simply empty.
pub fn page_offset(page: u64, per_page: u64) -> u64 {
    page.saturating_sub(1).saturating_mul(per_page).min(MAX_KEY)
}

/// The requested page: `?page=` when PHP's `FILTER_VALIDATE_INT` accepts it and it is at least 1,
/// else 1.
pub fn page_number(request: &Request) -> u64 {
    let query = request.uri().query().unwrap_or("");
    let raw = query
        .split('&')
        .filter_map(|pair| pair.split_once('=').or(Some((pair, ""))))
        .filter(|(key, _)| decode_component(key) == "page")
        .map(|(_, value)| decode_component(value))
        .next_back();
    raw.and_then(|value| php_int(&value))
        .filter(|page| *page >= 1)
        .map_or(1, |page| page.unsigned_abs())
}

fn decode_component(text: &str) -> String {
    String::from_utf8_lossy(&decode_bytes(text)).into_owned()
}

/// A query string component decoded as PHP's `urldecode` does: a `+` is a space, `%` and two hex
/// digits are that byte, and any other `%` stands for itself.
fn decode_bytes(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => out.push(b' '),
            b'%' if index + 2 < bytes.len()
                && bytes[index + 1].is_ascii_hexdigit()
                && bytes[index + 2].is_ascii_hexdigit() =>
            {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("00");
                out.push(u8::from_str_radix(hex, 16).unwrap_or(0));
                index += 2;
            }
            byte => out.push(byte),
        }
        index += 1;
    }
    out
}

fn php_int(text: &str) -> Option<i64> {
    let text = text.trim_matches([' ', '\t', '\n', '\r', '\x0b', '\0']);
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if digits.len() > 1 && digits.starts_with('0') {
        return None;
    }
    text.parse().ok()
}

/// `?q=` as Laravel leaves it after `TrimStrings` and `ConvertEmptyStringsToNull` (docs/WIRE.md
/// section 10.1); `None` when there is no term, which searches nothing.
pub fn search_term(request: &Request) -> Option<String> {
    query_term(request.uri().query().unwrap_or(""))
}

/// The search term of a raw query string, read as PHP reads it: each component decoded as
/// `urldecode` does, a key's leading spaces dropped, the last `q` or `q[...]` key deciding (an
/// array is no term), then trimmed as `Str::trim` trims. `None` when there is none, it is an
/// array, it is not valid UTF-8, it is blank once trimmed, or it holds a NUL.
fn query_term(query: &str) -> Option<String> {
    let mut term = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = decode_component(key);
        let key = key.trim_start_matches(' ');
        if key == "q" {
            term = Some(decode_bytes(value));
        } else if key.strip_prefix("q[").is_some_and(|rest| rest.contains(']')) {
            term = None;
        }
    }
    let term = String::from_utf8(term?).ok()?;
    let term = term.trim_matches(trimmed);
    // A NUL inside the term is no term: PostgreSQL refuses it in text.
    (!term.is_empty() && !term.contains('\0')).then(|| term.to_owned())
}

/// What Laravel's `Str::trim` strips from both ends of input: whitespace and the invisible
/// characters of `Str::INVISIBLE_CHARACTERS` (zero-width spaces, joiners, marks, fillers).
fn trimmed(character: char) -> bool {
    matches!(
        u32::from(character),
        0x00 | 0x09..=0x0d
            | 0x20
            | 0x85
            | 0xa0
            | 0xad
            | 0x34f
            | 0x61c
            | 0x115f
            | 0x1160
            | 0x1680
            | 0x17b4
            | 0x17b5
            | 0x180e
            | 0x2000..=0x200f
            | 0x2028
            | 0x2029
            | 0x202f
            | 0x205f
            | 0x2060..=0x2065
            | 0x206a..=0x206f
            | 0x2800
            | 0x3000
            | 0x3164
            | 0xfeff
            | 0xffa0
            | 0x1d159
            | 0x1d173..=0x1d17a
            | 0xe0020
    )
}

/// Logs, once per process, that the index of `resource` skips its named `scope` because the model
/// has no `function` of its own in an `impl` block, so the index keeps every row the scope would
/// leave out (docs/WIRE.md section 10.2). A misspelt name falls back the same way.
pub fn unwritten_scope(resource: &str, scope: &str, function: &str) {
    if first_time(format!("{resource}.{scope}")) {
        tracing::warn!(
            resource,
            scope,
            "udo: a named scope is not written, so the index keeps every row; write `pub fn {function}(request: &Request, \
             query: Builder<Self>) -> Builder<Self>` in an `impl {resource}` block"
        );
    }
}

/// Whether `key` is seen for the first time in this process.
fn first_time(key: String) -> bool {
    static SEEN: std::sync::Mutex<std::collections::BTreeSet<String>> =
        std::sync::Mutex::new(std::collections::BTreeSet::new());
    SEEN.lock().map(|mut seen| seen.insert(key)).unwrap_or(false)
}

/// The condition a row matches the search by: one of `columns` contains `term`, its `\`, `%`
/// and `_` matching only themselves. Each column is quoted for the connection's database, and
/// both sides are lower-cased by the database and compared byte for byte on MySQL and MariaDB,
/// whose default collations would also ignore accents, which PostgreSQL does not. SQLite takes
/// the term as a case-blind `like` with a backslash escape.
pub fn search(columns: &[&str], term: &str) -> laravel::Result<laravel::db::Condition> {
    let driver = laravel::db::default_connection()?.driver();
    let mut pattern = String::with_capacity(term.len() + 2);
    pattern.push('%');
    for character in term.chars() {
        if matches!(character, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('%');
    Ok(laravel::db::any(columns.iter().map(|column| {
        // A UDO field name is `[a-z][a-z0-9_]*`, so quoting needs no escapes.
        let quoted = match driver {
            laravel::db::Driver::MySql | laravel::db::Driver::MariaDb => format!("`{column}`"),
            _ => format!("\"{column}\""),
        };
        let lowered = laravel::db::expr(laravel::db::raw!(laravel::db::sqlx::AssertSqlSafe(format!(
            "lower({quoted})"
        ))));
        if matches!(driver, laravel::db::Driver::Sqlite) {
            lowered.contains(term)
        } else {
            lowered.like_case_sensitive(laravel::db::raw!("lower({pattern})"))
        }
    })))
}

/// PHP's `rawurlencode` (RFC 3986), which Laravel's page links encode their query with: every
/// byte but `A-Z a-z 0-9 - _ . ~` as `%XX`.
fn raw_url_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// An unpaginated resource collection: `{"data": [...]}`, no links or meta (docs/WIRE.md
/// section 7.4).
pub fn collection(data: Vec<Value>) -> Json<Value> {
    Json(json!({ "data": data }))
}

/// Laravel's paginated resource collection: `data`, `links` and `meta`, with absolute URLs.
pub fn page_envelope(request: &Request, data: Vec<Value>, total: u64, per_page: u64, page: u64) -> Json<Value> {
    searched_page(request, data, total, per_page, page, None)
}

/// [`page_envelope`] for a searched index: a term is carried into every page link before the
/// page, as Laravel's `$paginator->appends('q', $term)` does.
pub fn searched_page(
    request: &Request,
    data: Vec<Value>,
    total: u64,
    per_page: u64,
    page: u64,
    term: Option<String>,
) -> Json<Value> {
    let path = request.url().trim_end_matches('/').to_owned();
    let query = term.map_or_else(String::new, |term| format!("q={}&", raw_url_encode(&term)));
    let url = |page: u64| format!("{path}?{query}page={page}");
    let last = total.div_ceil(per_page).max(1);
    let count = data.len() as u64;
    let (from, to) = if count == 0 {
        (Value::Null, Value::Null)
    } else {
        let from = page_offset(page, per_page).saturating_add(1);
        (json!(from), json!(from.saturating_add(count - 1)))
    };
    let prev = (page > 1).then(|| page - 1);
    let next = (page < last).then(|| page + 1);
    let mut links = vec![json!({
        "url": prev.map(url),
        "label": "&laquo; Previous",
        "page": prev,
        "active": false,
    })];
    for entry in window(page, last) {
        links.push(match entry {
            Some(n) => json!({ "url": url(n), "label": n.to_string(), "page": n, "active": n == page }),
            None => json!({ "url": null, "label": "...", "active": false }),
        });
    }
    links.push(json!({
        "url": next.map(url),
        "label": "Next &raquo;",
        "page": next,
        "active": false,
    }));
    Json(json!({
        "data": data,
        "links": {
            "first": url(1),
            "last": url(last),
            "prev": prev.map(url),
            "next": next.map(url),
        },
        "meta": {
            "current_page": page,
            "from": from,
            "last_page": last,
            "links": links,
            "path": path,
            "per_page": per_page,
            "to": to,
            "total": total,
        },
    }))
}

/// Laravel's `UrlWindow` with three pages on each side: page numbers, `None` for a gap.
fn window(current: u64, last: u64) -> Vec<Option<u64>> {
    let range = |from: u64, to: u64| (from..=to).map(Some).collect::<Vec<_>>();
    if last < 14 {
        return range(1, last);
    }
    if current <= 7 {
        return [range(1, 10), vec![None], range(last - 1, last)].concat();
    }
    if current > last - 7 {
        return [range(1, 2), vec![None], range(last - 9, last)].concat();
    }
    [
        range(1, 2),
        vec![None],
        range(current - 3, current + 3),
        vec![None],
        range(last - 1, last),
    ]
    .concat()
}

tokio::task_local! {
    static TENANT: Option<u64>;
    static USER: Option<u64>;
    static STORED: Stored;
}

/// A generated input: the position of each field in UDO order, the order the 422 body lists them in.
pub trait WireInput {
    fn position(field: &str) -> usize;
}

/// Validate the request as `T`, with the current tenant visible to tenant-scoped rules, and
/// list the failing fields in UDO order.
pub async fn validate<T>(request: &Request, tenant: Option<u64>) -> laravel::Result<T>
where
    T: DeserializeOwned + ValidatesRequest + WireInput + Send,
{
    match TENANT.scope(tenant, request.validate::<T>()).await {
        Ok(input) => Ok(input),
        Err(ValidationError::Invalid(errors)) => Err(in_field_order(&errors, T::position).into()),
        Err(ValidationError::Failed(error)) => Err(error),
    }
}

/// [`validate`], with the authenticated user (`None` for a guest) visible to the relation write
/// rules too: a related model whose resource is `ownedBy` has only that user's rows (docs/WIRE.md
/// section 5.4).
pub async fn validate_as<T>(request: &Request, tenant: Option<u64>, user: Option<u64>) -> laravel::Result<T>
where
    T: DeserializeOwned + ValidatesRequest + WireInput + Send,
{
    USER.scope(user, validate(request, tenant)).await
}

/// A failing key's place among `rules`, the input's rule keys in Laravel's order (docs/WIRE.md
/// section 5.4): a list index stands for `*`, and the keys of one rule follow their first index,
/// so every item's id comes before every item's first pivot column.
pub fn rule_position(field: &str, rules: &[&str]) -> usize {
    let mut index = 0;
    let mut seen = false;
    let pattern: Vec<&str> = field
        .split('.')
        .map(|segment| match segment.parse::<usize>() {
            Ok(n) => {
                if !seen {
                    index = n.min(999_999);
                    seen = true;
                }
                "*"
            }
            Err(_) => segment,
        })
        .collect();
    let pattern = pattern.join(".");
    rules
        .iter()
        .position(|rule| *rule == pattern)
        .map_or(usize::MAX, |rank| rank * 1_000_000 + index)
}

/// Validate an update as `T` like [`validate`], with the row being updated as [`Stored`] holds it,
/// for [`KeptExclusive`].
pub async fn validate_update<T>(request: &Request, tenant: Option<u64>, stored: Stored) -> laravel::Result<T>
where
    T: DeserializeOwned + ValidatesRequest + WireInput + Send,
{
    STORED.scope(stored, validate(request, tenant)).await
}

/// [`validate_update`], with the authenticated user visible to the relation write rules too, as
/// [`validate_as`] has it: an update whose body writes relations and whose UDO has exclusive groups.
pub async fn validate_update_as<T>(
    request: &Request,
    tenant: Option<u64>,
    stored: Stored,
    user: Option<u64>,
) -> laravel::Result<T>
where
    T: DeserializeOwned + ValidatesRequest + WireInput + Send,
{
    USER.scope(user, STORED.scope(stored, validate(request, tenant))).await
}

/// Which columns of the UDO's exclusive groups hold a value in the row an update changes, by wire
/// name, as Laravel's `required` rule reads a value: not null, not a blank string, not an empty
/// array or object. A row the request may not read (another user's) is read as holding none.
pub struct Stored {
    readable: bool,
    filled: Vec<(&'static str, bool)>,
}

impl Stored {
    /// Nothing read yet, from a row the request may read or not.
    pub fn new(readable: bool) -> Self {
        Self {
            readable,
            filled: Vec::new(),
        }
    }

    /// The stored `value` of the column `name`.
    #[must_use]
    pub fn column<T: Serialize>(mut self, name: &'static str, value: &T) -> Self {
        let filled = self.readable
            && serde_json::to_value(value).is_ok_and(|value| match value {
                Value::Null => false,
                Value::String(text) => !php_blank(&text),
                Value::Array(items) => !items.is_empty(),
                Value::Object(entries) => !entries.is_empty(),
                _ => true,
            });
        self.filled.push((name, filled));
        self
    }

    fn filled(&self, name: &str) -> bool {
        self.filled.iter().any(|(column, filled)| *column == name && *filled)
    }
}

/// Whether a string is blank as PHP's `trim()`, and so Laravel's `required`, reads it: only
/// ASCII whitespace and NUL are trimmed, so a no-break space is a value, as on laravel.
fn php_blank(text: &str) -> bool {
    text.trim_matches([' ', '\t', '\n', '\r', '\0', '\x0B']).is_empty()
}

/// Whether a submitted value is filled as Laravel's `required` rule reads it.
fn input_filled(value: &InputValue) -> bool {
    match value {
        InputValue::Null => false,
        InputValue::String(text) => !php_blank(text),
        InputValue::Array(items) => !items.is_empty(),
        InputValue::Object(entries) => !entries.is_empty(),
        _ => true,
    }
}

/// A column of an exclusive group on update (docs/WIRE.md section 8.7): Laravel's `prohibits`
/// and, in a `required` group, `required_without_all`, with their messages, judged against the
/// row as it would be stored. A column of the group the request leaves out keeps its stored value
/// (inside [`validate_update`]); a column the request leaves out is not checked, as it does not
/// change. `others` are the group's other columns by wire name.
pub struct KeptExclusive {
    pub others: &'static [&'static str],
    pub prohibits: bool,
    pub required: bool,
}

impl ValidationRule for KeptExclusive {
    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {
        let Some(value) = field.value else {
            return Ok(());
        };
        let kept = |name: &str| match field.get(name) {
            Some(sent) => input_filled(sent),
            None => STORED.try_with(|stored| stored.filled(name)).unwrap_or(false),
        };
        let another = self.others.iter().any(|other| kept(other));
        let labels = self
            .others
            .iter()
            .map(|other| other.replace('_', " "))
            .collect::<Vec<_>>()
            .join(" / ");
        if self.prohibits && another && input_filled(value) {
            return Err(field.reject(format!("The :attribute field prohibits {labels} from being present.")));
        }
        if self.required && !another && !input_filled(value) {
            return Err(field.reject(format!(
                "The :attribute field is required when none of {labels} are present."
            )));
        }
        Ok(())
    }

    fn implicit(&self) -> bool {
        true
    }
}

fn in_field_order(errors: &InvalidInput, position: fn(&str) -> usize) -> InvalidInput {
    let mut entries: Vec<_> = errors.errors().iter().collect();
    entries.sort_by_key(|(name, _)| position(name));
    let mut ordered = InvalidInput::new();
    for (name, messages) in entries {
        for message in messages {
            ordered.add(name.clone(), message.clone());
        }
    }
    ordered
}

/// The tenant the request being validated belongs to, inside [`validate`].
pub fn current_tenant() -> Option<u64> {
    TENANT.try_with(|tenant| *tenant).ok().flatten()
}

/// A model as Laravel's scoped model queries see it: its tenant's rows only, and not
/// soft-deleted. udo-gen implements it for every model it generates. A model of your own that a
/// generated resource references or eager-loads implements it by hand; for a model with neither
/// a tenant key nor soft deletes, `impl TenantScope for Model {}` is all it takes.
#[diagnostic::on_unimplemented(
    message = "`{Self}` does not implement `crate::udo::runtime::TenantScope`",
    note = "a model udo-gen did not generate needs `impl crate::udo::runtime::TenantScope for {Self} {{}}` \
            (add `in_tenant` or `without_trashed` when it has a tenant key or soft deletes); see src/udo/hooks.rs"
)]
pub trait TenantScope: Model + Sized {
    /// Whether the model is tenant-scoped (`in_tenant` narrows a query), so a relation write from
    /// a resource outside tenancy reads its ids in the current tenant (docs/WIRE.md section 5.4).
    const TENANTED: bool = false;

    /// `query` narrowed to rows of `tenant`, or unchanged for a model without a tenant key.
    fn in_tenant(query: Builder<Self>, tenant: u64) -> Builder<Self> {
        let _ = tenant;
        query
    }

    /// `query` without soft-deleted rows, or unchanged for a model without soft deletes.
    fn without_trashed(query: Builder<Self>) -> Builder<Self> {
        query
    }

    /// Whether the model's resource is `ownedBy` a user, so a relation write links, answers and
    /// replaces only the rows the current user owns (docs/WIRE.md section 5.4).
    const OWNED: bool = false;

    /// `query` narrowed to the rows `user` owns (none for a guest), for an `OWNED` model;
    /// unchanged for any other.
    fn owned_by(query: Builder<Self>, user: Option<u64>) -> Builder<Self> {
        let _ = user;
        query
    }
}

/// `query` as a scoped model query sees it: not soft-deleted and, given a tenant, in it.
pub fn scoped<M: TenantScope>(query: Builder<M>, tenant: Option<u64>) -> Builder<M> {
    let query = M::without_trashed(query);
    match tenant {
        Some(tenant) => M::in_tenant(query, tenant),
        None => query,
    }
}

/// The constraint for an eager load: the related rows a scoped model query would load.
pub fn related<M: TenantScope>(tenant: Option<u64>) -> impl FnOnce(Builder<M>) -> Builder<M> {
    move |query| scoped(query, tenant)
}

/// `query` narrowed, for an `OWNED` model, to the rows `user` owns (none for a guest); unchanged
/// for any other. A relation write's answer, every belongsToMany's eager load and an owned sync
/// read through it, so a row another user owns and has linked to a shared parent is never
/// answered or replaced (docs/WIRE.md section 5.4).
pub fn own<M: TenantScope>(query: Builder<M>, user: Option<u64>) -> Builder<M> {
    if M::OWNED { M::owned_by(query, user) } else { query }
}

/// `query` narrowed, for a `TENANTED` model, to the rows of `tenant`, soft-deleted ones included;
/// unchanged for any other model or without a tenant. A sync from a resource outside tenancy reads
/// through it, so it replaces only the links to the current tenant's rows, the ones its answer and
/// eager load read, and a link made from another tenant is neither seen nor removed (docs/WIRE.md
/// section 5.4).
pub fn tenant_rows<M: TenantScope>(query: Builder<M>, tenant: Option<u64>) -> Builder<M> {
    match tenant {
        Some(tenant) if M::TENANTED => M::in_tenant(query, tenant),
        _ => query,
    }
}

/// The constraint for a belongsToMany's eager load: the related rows a scoped model query
/// would load ([`related`]) that the user may see ([`own`]).
pub fn related_own<M: TenantScope>(tenant: Option<u64>, user: Option<u64>) -> impl FnOnce(Builder<M>) -> Builder<M> {
    move |query| own(scoped(query, tenant), user)
}

/// Locks the row of `table` whose id is `id` until the transaction `tx` ends, so two relation
/// writes of one row run one after the other: two attaches of the same new id never both insert
/// it (docs/WIRE.md section 5.4). On PostgreSQL the lock is `FOR NO KEY UPDATE`, which conflicts
/// with itself but not with the foreign key checks of inserts that reference the row (another
/// pivot, a child table); MySQL and MariaDB have no such strength, so it is `FOR UPDATE` there.
pub async fn lock_for_relations(tx: &mut AnyTransaction<'_>, table: &str, id: u64) -> laravel::Result<()> {
    let sql = match tx.driver() {
        Driver::Postgres => format!("SELECT \"id\" FROM \"{table}\" WHERE \"id\" = $1 FOR NO KEY UPDATE"),
        Driver::MySql | Driver::MariaDb => format!("SELECT `id` FROM `{table}` WHERE `id` = ? FOR UPDATE"),
        _ => format!("SELECT \"id\" FROM \"{table}\" WHERE \"id\" = ?"),
    };
    tx.query(AssertSqlSafe(sql)).bind(id).statement().await?;
    Ok(())
}

/// Whether a row of `M` with this key exists in the current tenant and is not soft-deleted (seen
/// through [`TenantScope`]), for the generated tenant-scoped existence rules.
///
/// Fails closed: outside [`validate`], no tenant is in scope, and the rule answers a 500 instead
/// of accepting a parent from any tenant. A handler that overrides `store` or `update` must
/// validate with `wire::validate(&request, Some(tenant))`, not `request.validate()`.
pub async fn exists_in_tenant<M, F>(field: &Field<'_>, find: F) -> Result<(), RuleError>
where
    M: TenantScope,
    F: FnOnce(u64) -> Builder<M>,
{
    // A value that is no key at all fails the field's own type rule.
    let Some(key) = field.value.and_then(input_key) else {
        return Ok(());
    };
    let Some(tenant) = current_tenant() else {
        let message = "A tenant-scoped rule ran without a tenant: validate with crate::udo::runtime::validate.";
        return Err(RuleError::Failed(laravel::abort_with(500, message)));
    };
    let found = key <= MAX_KEY && scoped(find(key), Some(tenant)).exists().await?;
    if found {
        Ok(())
    } else {
        Err(field.reject("The selected :attribute is invalid."))
    }
}

/// Whether a row of `M` with this key may be linked by a relation write (docs/WIRE.md section
/// 5.4): seen through [`TenantScope`] when `in_tenant` (in the current tenant, not soft-deleted),
/// else read from the table directly; and, for an `OWNED` model, owned by the current user, so a
/// write never links or answers another user's row (a guest owns none).
///
/// Fails closed: a tenant-scoped check outside [`validate`], or an owned model's check outside
/// [`validate_as`], answers a 500 instead of accepting the row.
pub async fn exists_related<M, F>(field: &Field<'_>, find: F, in_tenant: bool) -> Result<(), RuleError>
where
    M: TenantScope,
    F: FnOnce(u64) -> Builder<M>,
{
    // A value that is no key at all fails the field's own type rule.
    let Some(key) = field.value.and_then(input_key) else {
        return Ok(());
    };
    let rejected = || Err(field.reject("The selected :attribute is invalid."));
    if key > MAX_KEY {
        return rejected();
    }
    let mut query = find(key);
    if in_tenant {
        let Some(tenant) = current_tenant() else {
            let message = "A tenant-scoped rule ran without a tenant: validate with crate::udo::runtime::validate.";
            return Err(RuleError::Failed(laravel::abort_with(500, message)));
        };
        query = scoped(query, Some(tenant));
    }
    if M::OWNED {
        let Ok(user) = USER.try_with(|user| *user) else {
            let message = "An ownedBy rule ran without the user: validate with crate::udo::runtime::validate_as.";
            return Err(RuleError::Failed(laravel::abort_with(500, message)));
        };
        if user.is_none() {
            return rejected();
        }
        query = M::owned_by(query, user);
    }
    if query.exists().await? { Ok(()) } else { rejected() }
}

fn input_key(value: &InputValue) -> Option<u64> {
    match value {
        InputValue::Number(number) => number.as_u64(),
        InputValue::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// A nullable `hashed` field of a create: the hash, or `None` for `null`.
pub async fn hash_nullable(value: &Option<String>) -> laravel::Result<Option<PasswordHash>> {
    match value {
        Some(text) => Ok(Some(laravel::hash::make(text).await?)),
        None => Ok(None),
    }
}

/// A nullable `hashed` field that may be left out: `None` when it was, else the hash or `None`
/// for a present `null`.
pub async fn hash_sometimes(value: &Sometimes<Option<String>>) -> laravel::Result<Option<Option<PasswordHash>>> {
    match value {
        Sometimes::Missing => Ok(None),
        Sometimes::Present(value) => hash_nullable(value).await.map(Some),
    }
}

/// Stands in for `auth` middleware when `rust.guard` is not set in `udo/config.json`: every
/// request is refused with a 500 that says so, rather than let through unauthenticated.
pub struct MissingGuard;

impl Middleware for MissingGuard {
    async fn handle(&self, request: Request, next: Next) -> laravel::Result<Response> {
        let _ = (request, next);
        let message =
            "These routes need authentication: set rust.guard in udo/config.json to a RequestGuard and run udo gen.";
        Err(laravel::abort_with(500, message))
    }
}

/// Laravel's `boolean`: only `true`, `false`, `0`, `1`, `"0"` and `"1"`.
pub struct StrictBoolean;

impl ValidationRule for StrictBoolean {
    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {
        let accepted = match field.value {
            None | Some(InputValue::Null | InputValue::Bool(_)) => true,
            Some(InputValue::Number(number)) => matches!(number.as_i64(), Some(0 | 1)),
            Some(InputValue::String(text)) => matches!(text.as_str(), "0" | "1"),
            Some(_) => false,
        };
        if accepted {
            Ok(())
        } else {
            Err(field.reject("The :attribute field must be true or false."))
        }
    }
}

/// Laravel's `date_format:H:i:s`: exactly `HH:MM:SS`.
pub struct TimeOfDay;

impl ValidationRule for TimeOfDay {
    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {
        let Some(InputValue::String(text)) = field.value else {
            return Ok(());
        };
        let bytes = text.as_bytes();
        let shaped = bytes.len() == 8
            && bytes[2] == b':'
            && bytes[5] == b':'
            && [0, 1, 3, 4, 6, 7].iter().all(|index| bytes[*index].is_ascii_digit());
        let valid = shaped && text[0..2] < *"24" && text[3..5] < *"60" && text[6..8] < *"60";
        if valid {
            Ok(())
        } else {
            Err(field.reject("The :attribute field must match the format H:i:s."))
        }
    }
}

/// Laravel's `array`: a JSON object or list, and `null` only on a nullable field.
pub struct JsonArray {
    pub nullable: bool,
}

impl ValidationRule for JsonArray {
    async fn validate(&self, field: &Field<'_>) -> Result<(), RuleError> {
        match field.value {
            None | Some(InputValue::Array(_) | InputValue::Object(_)) => Ok(()),
            Some(InputValue::Null) if self.nullable => Ok(()),
            Some(_) => Err(field.reject("The :attribute field must be an array.")),
        }
    }

    fn implicit(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_KEY, OwnerKey, ToWire, decimal_text, first_time, page_offset, php_blank, php_int, query_term, window,
        with_pivot,
    };
    use serde_json::{Value, json};

    fn labels(current: u64, last: u64) -> String {
        window(current, last)
            .into_iter()
            .map(|page| page.map_or_else(|| "...".to_owned(), |n| n.to_string()))
            .collect::<Vec<_>>()
            .join(",")
    }

    #[test]
    fn page_links_use_laravels_window() {
        assert_eq!(labels(2, 13), "1,2,3,4,5,6,7,8,9,10,11,12,13");
        assert_eq!(labels(1, 20), "1,2,3,4,5,6,7,8,9,10,...,19,20");
        assert_eq!(labels(10, 20), "1,2,...,7,8,9,10,11,12,13,...,19,20");
        assert_eq!(labels(20, 20), "1,2,...,11,12,13,14,15,16,17,18,19,20");
    }

    #[test]
    fn blank_is_what_php_trim_leaves_empty() {
        assert!(php_blank(""));
        assert!(php_blank(" \t\n\r\0\x0B"));
        assert!(!php_blank("\u{a0}"));
        assert!(!php_blank(" P1 "));
    }

    #[test]
    fn an_unwritten_scope_is_logged_once() {
        assert!(first_time("Booking.upcoming".to_owned()));
        assert!(!first_time("Booking.upcoming".to_owned()));
        assert!(first_time("Booking.past".to_owned()));
    }

    #[test]
    fn page_numbers_are_read_as_php_reads_integers() {
        assert_eq!(php_int("2"), Some(2));
        assert_eq!(php_int("+2"), Some(2));
        assert_eq!(php_int(" 2 "), Some(2));
        assert_eq!(php_int("2.0"), None);
        assert_eq!(php_int("02"), None);
        assert_eq!(php_int("abc"), None);
        assert_eq!(php_int("-1"), Some(-1));
    }

    #[test]
    fn search_terms_are_read_as_laravel_leaves_them() {
        assert_eq!(query_term("q=+quay+traders+").as_deref(), Some("quay traders"));
        assert_eq!(query_term("q=100%").as_deref(), Some("100%"));
        assert_eq!(query_term("q=%zz%4").as_deref(), Some("%zz%4"));
        assert_eq!(query_term("q=a&q=b").as_deref(), Some("b"));
        assert_eq!(query_term("q=a&q[]=b"), None);
        assert_eq!(query_term("q[]=b&q=a").as_deref(), Some("a"));
        assert_eq!(query_term("q[=b").as_deref(), None);
        assert_eq!(query_term("%20q=a").as_deref(), Some("a"));
        assert_eq!(query_term("q=%E2%80%8Bquay%E2%80%8B").as_deref(), Some("quay"));
        assert_eq!(query_term("q=%E2%80%8B"), None);
        assert_eq!(query_term("q=%FF"), None);
        assert_eq!(query_term("q=%20%20"), None);
        // A NUL inside the term is no term; at either end it is trimmed.
        assert_eq!(query_term("q=a%00b"), None);
        assert_eq!(query_term("q=%00a%00").as_deref(), Some("a"));
        assert_eq!(query_term("page=2"), None);
    }

    #[test]
    fn offsets_stay_within_a_bigint() {
        assert_eq!(page_offset(1, 25), 0);
        assert_eq!(page_offset(3, 25), 50);
        assert_eq!(page_offset(u64::MAX, 25), MAX_KEY);
        assert_eq!(page_offset(MAX_KEY, 2), MAX_KEY);
    }

    #[test]
    fn owner_keys_read_any_integer_column() {
        assert_eq!(7_u32.owner_key(), Some(7));
        assert_eq!(Some(7_i32).owner_key(), Some(7));
        assert_eq!(None::<i32>.owner_key(), None);
        assert_eq!((-1_i64).owner_key(), None);
    }

    #[test]
    fn decimals_round_half_away_from_zero() {
        assert_eq!(decimal_text("1200.5", 2), "1200.50");
        assert_eq!(decimal_text("99.999", 2), "100.00");
        assert_eq!(decimal_text("-2.345", 2), "-2.35");
        assert_eq!(decimal_text("-0.001", 2), "0.00");
        assert_eq!(decimal_text("0", 2), "0.00");
        assert_eq!(decimal_text("7.4", 0), "7");
        assert_eq!(decimal_text("9.5", 0), "10");
        assert_eq!(decimal_text("1.5E-7", 2), "0.00");
        assert_eq!(decimal_text("1.25E+2", 1), "125.0");
        assert_eq!(decimal_text("0.005", 2), "0.01");
    }

    #[test]
    fn resource_field_values_encode_at_any_depth() {
        assert_eq!(Some(3_i64).to_wire(), json!(3));
        assert_eq!(None::<bool>.to_wire(), Value::Null);
        assert_eq!(vec![Some("a".to_owned()), None].to_wire(), json!(["a", null]));
    }

    #[test]
    fn pivots_carry_both_keys() {
        let rows = [json!({ "id": 4, "name": "urgent" })];
        let expected = json!([{ "id": 4, "name": "urgent", "pivot": { "project_id": 7, "tag_id": 4 } }]);
        assert_eq!(with_pivot(&rows, "project_id", 7, "tag_id"), expected);
    }
}
