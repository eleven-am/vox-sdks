/** A value Vox sent that this SDK version does not know. */
export interface UnknownValue {
  readonly unknown: string;
}

/**
 * Classifies a string against a fixed set, keeping unrecognised values.
 *
 * @param known - The values this SDK version recognises.
 * @param value - The string Vox sent.
 * @returns The value when recognised, otherwise `{ unknown: value }`.
 */
export function knownOrUnknown<Known extends string>(
  known: readonly Known[],
  value: string,
): Known | UnknownValue {
  return (known as readonly string[]).includes(value) ? (value as Known) : { unknown: value };
}

/**
 * Renders a classified value as its wire string.
 *
 * @param value - A known literal or an {@link UnknownValue}.
 * @returns The string Vox sent.
 */
export function valueText(value: string | UnknownValue): string {
  return typeof value === "string" ? value : value.unknown;
}
