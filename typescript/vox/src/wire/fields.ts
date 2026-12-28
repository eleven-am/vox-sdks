import { protocolError } from "../errors.js";
import { structToJson, type JsonObject, type WireStruct } from "../json.js";

/**
 * Reads a 64-bit integer field that the decoder delivers as a string.
 *
 * @param value - The decoded field.
 * @param field - The field name, for the error message.
 * @returns The value as a number.
 * @throws {VoxError} `protocol` when the value exceeds the safe-integer range.
 */
export function longToNumber(value: string | number, field: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw protocolError(`${field} is not a safe integer: ${String(value)}`);
  }
  return number;
}

/**
 * Maps an empty string, which proto3 uses for "absent", to undefined.
 *
 * @param value - A decoded string field.
 * @returns The string, or undefined when empty.
 */
export function presentString(value: string): string | undefined {
  return value === "" ? undefined : value;
}

/**
 * Builds an object carrying one field only when it has a value.
 *
 * @param name - The field name.
 * @param value - The value, or undefined to omit the field.
 * @returns `{ [name]: value }`, or an empty object.
 */
export function optionalField<Name extends string, Value>(
  name: Name,
  value: Value | undefined,
): { [Key in Name]?: Value } {
  return value === undefined ? {} : ({ [name]: value } as { [Key in Name]?: Value });
}

/**
 * Decodes an optional struct to a JSON object.
 *
 * @param struct - The decoded struct, or null/undefined when absent.
 * @returns The object, or an empty object when absent.
 */
export function decodeParams(struct: WireStruct | null | undefined): JsonObject {
  return struct ? structToJson(struct) : {};
}

/**
 * Reads the payload of a oneof member that the message says is set.
 *
 * @param payload - The member's decoded payload.
 * @param member - The member name, for the error message.
 * @returns The payload.
 * @throws {VoxError} `protocol` when the payload is absent.
 */
export function requiredPayload<Payload>(
  payload: Payload | null | undefined,
  member: string,
): Payload {
  if (payload === undefined || payload === null) {
    throw protocolError(`Vox set ${member} without a payload`);
  }
  return payload;
}
