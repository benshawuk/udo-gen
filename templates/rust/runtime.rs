//! DO NOT EDIT. Written by udo-gen and rewritten on every `udo gen`.
//!
//! The runtime that the generated models, inputs, resources and handlers share: the encoders for
//! the udo-gen wire contract (docs/WIRE.md in udo-gen), the paginator envelope, the hand-off of
//! the current tenant to validation rules, and the few rules whose Laravel PHP behaviour the
//! framework's built-in rules do not match.

use laravel::db::Builder;
use laravel::model::Model;
use laravel::numeric::Decimal;
use laravel::prelude::*;
use laravel::time::Timestamp;
use laravel::time::civil::{Date, Time};
use laravel::validation::{
    Field, InputValue, InvalidInput, RuleError, ValidatesRequest, ValidationError, ValidationRule,
};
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

/// A calendar day as the instant at its UTC midnight, as Eloquent serialises a `date` cast.
pub fn day_instant(value: &Date) -> Value {
    Value::String(value.strftime("%Y-%m-%dT00:00:00.000000Z").to_string())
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

/// Serde helpers for a model's own `Serialize`, which is what a related object reads as: dates
/// and instants as instants, decimals at their scale, JSON as PHP decodes it.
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
        super::day_instant(value).serialize(serializer)
    }

    pub fn optional_day<S: Serializer>(value: &Option<Date>, serializer: S) -> Result<S::Ok, S::Error> {
        super::optional(value, super::day_instant).serialize(serializer)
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

/// The 404 every missing, soft-deleted, other tenant's and not-owned row answers.
pub fn not_found() -> laravel::Error {
    laravel::abort_with(404, "Not Found.")
}

/// The row key in route parameter `name`, or a 404 when it is not a decimal integer.
pub fn route_key(request: &Request, name: &str) -> laravel::Result<u64> {
    request
        .route(name)
        .filter(|key| !key.is_empty() && key.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|key| key.parse().ok())
        .ok_or_else(not_found)
}

/// 404 unless the row's owner column holds the caller's id.
pub fn ensure_owned(owner: u64, user: Option<u64>) -> laravel::Result<()> {
    if user == Some(owner) { Ok(()) } else { Err(not_found()) }
}

/// The authenticated user's id an `ownedBy` resource needs, or a 401.
pub fn require_user(user: Option<u64>) -> laravel::Result<u64> {
    user.ok_or_else(|| laravel::abort_with(401, "Unauthenticated."))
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
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => out.push(b' '),
            b'%' if index + 2 < bytes.len() => {
                match std::str::from_utf8(&bytes[index + 1..index + 3])
                    .ok()
                    .and_then(|hex| u8::from_str_radix(hex, 16).ok())
                {
                    Some(byte) => {
                        out.push(byte);
                        index += 2;
                    }
                    None => out.push(b'%'),
                }
            }
            byte => out.push(byte),
        }
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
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

/// Laravel's paginated resource collection: `data`, `links` and `meta`, with absolute URLs.
pub fn page_envelope(request: &Request, data: Vec<Value>, total: u64, per_page: u64, page: u64) -> Json<Value> {
    let path = request.url().trim_end_matches('/').to_owned();
    let url = |page: u64| format!("{path}?page={page}");
    let last = total.div_ceil(per_page).max(1);
    let count = data.len() as u64;
    let (from, to) = if count == 0 {
        (Value::Null, Value::Null)
    } else {
        let from = (page - 1) * per_page + 1;
        (json!(from), json!(from + count - 1))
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

/// A model that may be tenant-scoped. udo-gen implements it for every model it generates; a
/// model of your own that a tenant-scoped resource references implements it by hand.
pub trait TenantScope: Model + Sized {
    /// `query` narrowed to rows of `tenant`, or unchanged for a model without a tenant key.
    fn in_tenant(query: Builder<Self>, tenant: u64) -> Builder<Self>;
}

/// Whether a row of `M` with this key exists in the current tenant (seen through
/// [`TenantScope`]), for the generated tenant-scoped existence rules.
pub async fn exists_in_tenant<M, F>(field: &Field<'_>, find: F) -> Result<(), RuleError>
where
    M: TenantScope,
    F: FnOnce(u64) -> Builder<M>,
{
    let Some(key) = field.value.and_then(input_key) else {
        return Ok(());
    };
    let mut query = find(key);
    if let Some(tenant) = current_tenant() {
        query = M::in_tenant(query, tenant);
    }
    if query.exists().await? {
        Ok(())
    } else {
        Err(field.reject("The selected :attribute is invalid."))
    }
}

fn input_key(value: &InputValue) -> Option<u64> {
    match value {
        InputValue::Number(number) => number.as_u64(),
        InputValue::String(text) => text.trim().parse().ok(),
        _ => None,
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
    use super::{decimal_text, php_int, window};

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
}
