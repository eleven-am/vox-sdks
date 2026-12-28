/** Any value representable in JSON. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;

/** A JSON object. */
export interface JsonObject {
  [key: string]: JsonValue;
}

/** The decoded form of a `google.protobuf.Value`. */
export interface WireValue {
  kind?: string | null;
  nullValue?: string;
  numberValue?: number;
  stringValue?: string;
  boolValue?: boolean;
  structValue?: WireStruct | null;
  listValue?: { values?: WireValue[] } | null;
}

/** The decoded form of a `google.protobuf.Struct`. */
export interface WireStruct {
  fields?: Record<string, WireValue>;
}

function valueToJson(value: WireValue): JsonValue {
  switch (value.kind) {
    case "numberValue":
      return value.numberValue ?? 0;
    case "stringValue":
      return value.stringValue ?? "";
    case "boolValue":
      return value.boolValue ?? false;
    case "structValue":
      return value.structValue ? structToJson(value.structValue) : {};
    case "listValue":
      return (value.listValue?.values ?? []).map(valueToJson);
    default:
      return null;
  }
}

/**
 * Converts a decoded `google.protobuf.Struct` to a plain JSON object.
 *
 * @param struct - The decoded struct.
 * @returns The same content as a JSON object.
 */
export function structToJson(struct: WireStruct): JsonObject {
  const object: JsonObject = {};
  for (const [key, value] of Object.entries(struct.fields ?? {})) {
    object[key] = valueToJson(value);
  }
  return object;
}

function jsonToValue(value: JsonValue): WireValue {
  if (value === null) return { nullValue: "NULL_VALUE" };
  if (typeof value === "number") return { numberValue: value };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (Array.isArray(value)) return { listValue: { values: value.map(jsonToValue) } };
  return { structValue: jsonToStruct(value) };
}

/**
 * Converts a plain JSON object to the encodable form of `google.protobuf.Struct`.
 *
 * @param object - The JSON object.
 * @returns The struct to place in a request message.
 */
export function jsonToStruct(object: JsonObject): WireStruct {
  const fields: Record<string, WireValue> = {};
  for (const [key, value] of Object.entries(object)) {
    fields[key] = jsonToValue(value);
  }
  return { fields };
}
