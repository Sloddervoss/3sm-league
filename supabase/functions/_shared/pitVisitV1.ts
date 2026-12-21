export type Fields = Record<string, unknown>;

export function exact(value: unknown, keys: string[]): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k));
}

// Check the calendar without truncating or reserializing the six-digit epoch.
export function utc(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^(?!0000)\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(
      value,
    )
  ) return false;
  const date = new Date(value.slice(0, 10) + "T00:00:00Z");
  return Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value.slice(0, 10);
}
