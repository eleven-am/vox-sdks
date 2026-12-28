import { protocolError } from "./errors.js";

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

function requiredMember<Member>(member: Member | undefined, name: string): Member {
  if (member === undefined) throw protocolError(`a protobuf Value is missing its ${name}`);
  return member;
}

function valueToJson(value: WireValue): JsonValue {
  switch (value.kind) {
    case "nullValue":
      return null;
    case "numberValue":
      return requiredMember(value.numberValue, "number_value");
    case "stringValue":
      return requiredMember(value.stringValue, "string_value");
    case "boolValue":
      return requiredMember(value.boolValue, "bool_value");
    case "structValue":
      return structToJson(requiredMember(value.structValue, "struct_value") ?? {});
    case "listValue":
      return (requiredMember(value.listValue, "list_value")?.values ?? []).map(valueToJson);
    default:
      throw protocolError("a protobuf Value has no kind set");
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

function valueToJsonOrNull(value: WireValue): JsonValue {
  switch (value.kind) {
    case "numberValue":
      return value.numberValue ?? null;
    case "stringValue":
      return value.stringValue ?? null;
    case "boolValue":
      return value.boolValue ?? null;
    case "structValue":
      return structToJsonOrNull(value.structValue ?? {});
    case "listValue":
      return (value.listValue?.values ?? []).map(valueToJsonOrNull);
    default:
      return null;
  }
}

/**
 * Converts a decoded `google.protobuf.Struct` to a plain JSON object, reading
 * every unset or incomplete Value as null instead of failing. For optional
 * enrichment whose own validation rejects a null where it expects data.
 *
 * @param struct - The decoded struct.
 * @returns The same content as a JSON object.
 */
export function structToJsonOrNull(struct: WireStruct): JsonObject {
  const object: JsonObject = {};
  for (const [key, value] of Object.entries(struct.fields ?? {})) {
    object[key] = valueToJsonOrNull(value);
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

/**
 * Parses a JSON document that Vox sent.
 *
 * @param document - The document text.
 * @param what - What the document is, for the error message.
 * @returns The parsed value.
 * @throws {VoxError} `protocol` when the text is not valid JSON.
 */
export function parseVoxJson(document: string, what: string): JsonValue {
  try {
    return JSON.parse(document) as JsonValue;
  } catch {
    throw protocolError(`${what} is not a valid JSON document`);
  }
}
