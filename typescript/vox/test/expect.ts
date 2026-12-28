import assert from "node:assert/strict";

export function expectEqual(label: string, input: unknown, got: unknown, want: unknown): void {
  const text = (value: unknown): string =>
    JSON.stringify(value, (_key, entry: unknown) =>
      entry instanceof Uint8Array ? `bytes(${Array.from(entry).join(",")})` : entry,
    );
  assert.deepStrictEqual(
    got,
    want,
    `${label}: input=${text(input)} got=${text(got)} want=${text(want)}`,
  );
}

export async function expectVoxError(
  label: string,
  input: unknown,
  action: () => unknown,
  want: Record<string, unknown> & { kind: string },
): Promise<void> {
  try {
    await action();
  } catch (failure) {
    const detail = (failure as { detail?: Record<string, unknown> }).detail;
    const got = detail ?? { thrown: String(failure) };
    for (const [key, value] of Object.entries(want)) {
      assert.deepStrictEqual(
        got[key],
        value,
        `${label}: input=${JSON.stringify(input)} got=${JSON.stringify(got)} want=${JSON.stringify(want)}`,
      );
    }
    return;
  }
  assert.fail(`${label}: input=${JSON.stringify(input)} got=no error want=${JSON.stringify(want)}`);
}
