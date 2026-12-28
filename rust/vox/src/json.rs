//! Conversions between `serde_json` values and the protobuf `Struct` wire form.

use crate::error::{Error, Result};
use prost_types::{ListValue, Struct, Value, value::Kind};
use serde_json::{Map, Number, Value as Json};

/// A JSON object, the only JSON shape the contract accepts for parameters.
pub type JsonObject = Map<String, Json>;

pub(crate) fn to_struct(object: &JsonObject) -> Struct {
    Struct {
        fields: object
            .iter()
            .map(|(key, value)| (key.clone(), to_value(value)))
            .collect(),
    }
}

pub(crate) fn from_struct(wire: Struct) -> Result<JsonObject> {
    wire.fields
        .into_iter()
        .map(|(key, value)| Ok((key, from_value(value)?)))
        .collect()
}

fn to_value(json: &Json) -> Value {
    let kind = match json {
        Json::Null => Kind::NullValue(0),
        Json::Bool(flag) => Kind::BoolValue(*flag),
        Json::Number(number) => Kind::NumberValue(number.as_f64().unwrap_or_default()),
        Json::String(text) => Kind::StringValue(text.clone()),
        Json::Array(items) => Kind::ListValue(ListValue {
            values: items.iter().map(to_value).collect(),
        }),
        Json::Object(object) => Kind::StructValue(to_struct(object)),
    };
    Value { kind: Some(kind) }
}

fn from_value(wire: Value) -> Result<Json> {
    let Some(kind) = wire.kind else {
        return Ok(Json::Null);
    };
    Ok(match kind {
        Kind::NullValue(_) => Json::Null,
        Kind::BoolValue(flag) => Json::Bool(flag),
        Kind::NumberValue(number) => Json::Number(number_from(number)?),
        Kind::StringValue(text) => Json::String(text),
        Kind::ListValue(list) => Json::Array(
            list.values
                .into_iter()
                .map(from_value)
                .collect::<Result<_>>()?,
        ),
        Kind::StructValue(object) => Json::Object(from_struct(object)?),
    })
}

/// The largest integer a JavaScript number holds exactly.
pub(crate) const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn number_from(number: f64) -> Result<Number> {
    if number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER as f64 {
        return Ok(Number::from(number as i64));
    }
    Number::from_f64(number)
        .ok_or_else(|| Error::Protocol(format!("Vox sent a non-finite number {number}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nested_objects_round_trip_through_struct() {
        let original = json!({"a": 1, "b": [true, null, "x", 2.5], "c": {"d": "e"}});
        let object = original.as_object().cloned().unwrap();
        let back = from_struct(to_struct(&object)).unwrap();
        assert_eq!(
            Json::Object(back),
            original,
            "input {original}: got a different object back"
        );
    }
}
