/**
 * Capture-only observation v1/v2 — shared pure parser and row-scope classifier.
 *
 * This module is deliberately standalone:
 *
 *  - no Deno/npm imports, no SDK, no runtime I/O, no logging, no clock;
 *  - never throws for ordinary JSON input;
 *  - returns a discriminated result with a stable code and path;
 *  - does not mutate its input and preserves validated raw values (including
 *    UUID case) for a future raw hash;
 *  - a bad observation closes only its own measurement row. The current V3
 *    frame and its other rows are outside this function's result shape.
 *
 * The existing opt-in ingest path uses this parser. v2 adds nullable sampled
 * fuel-quality facts; all accepted v1 bounds and exact-time rules are retained.
 */

export const OBSERVATION_V1_VERSION = 1 as const;

/** Compact `JSON.stringify` + UTF-8 cap for the observation value on the wire. */
export const OBSERVATION_V1_MAX_BYTES = 2048;

/** Upper bounds copied from the prior proposal; raw SDK sources are UNVERIFIED. */
export const OBSERVATION_V1_MAX_SAMPLES = 1_000_000;
export const OBSERVATION_V1_MAX_SECONDS = 86_400;

/**
 * Explicit tolerance between `firstSampleAt`/`lastSampleAt` and the raw row
 * bounds. The producer serialises milliseconds, so 1 ms is the only allowance;
 * there is no broader epsilon and no rounding.
 */
export const OBSERVATION_EDGE_TOLERANCE_SECONDS = 0.001;

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?Z$/;
const DECIMAL_PATTERN = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/;

/**
 * Exact internal comparison basis for the bounded `interval` numbers.
 *
 * JSON parsing has already collapsed the wire token into an IEEE-754 double,
 * so the original lexeme is not recoverable here. Comparisons therefore use
 * the canonical round-trip decimal representation (`value.toString()`) as an
 * exact decimal rational and cross-multiply it against integer-nanosecond
 * quantities. This is decimal canonical-value semantics, not binary-float
 * epsilon repair, and it makes no claim about the lost wire token.
 */
type Rational = { n: bigint; d: bigint };

const pow10 = (exponent: number): bigint => 10n ** BigInt(exponent);

const rationalOf = (value: number): Rational => {
  const match = DECIMAL_PATTERN.exec(value.toString());
  if (match === null) {
    // Unreachable for a finite number; keeps the helper total without throwing.
    return { n: 0n, d: 1n };
  }
  const fraction = match[3] ?? "";
  const exponent = match[4] === undefined ? 0 : Number(match[4]);
  const coefficient = BigInt(`${match[1]}${match[2]}${fraction}`);
  const scale = fraction.length - exponent;
  return scale >= 0
    ? { n: coefficient, d: pow10(scale) }
    : { n: coefficient * pow10(-scale), d: 1n };
};

const compareRational = (left: Rational, right: Rational): number => {
  const a = left.n * right.d;
  const b = right.n * left.d;
  return a < b ? -1 : a > b ? 1 : 0;
};

const addRational = (left: Rational, right: Rational): Rational => ({
  n: left.n * right.d + right.n * left.d,
  d: left.d * right.d,
});

const subtractRational = (left: Rational, right: Rational): Rational => ({
  n: left.n * right.d - right.n * left.d,
  d: left.d * right.d,
});

const EDGE_TOLERANCE = rationalOf(OBSERVATION_EDGE_TOLERANCE_SECONDS);
const ONE_SECOND: Rational = { n: 1n, d: 1n };

/** |reported - actualNs/1e9| <= exactly 1/1000 s. */
const edgeWithinTolerance = (reported: number, actualNs: bigint): boolean => {
  const difference = subtractRational(rationalOf(reported), {
    n: actualNs,
    d: 1_000_000_000n,
  });
  const absolute = difference.n < 0n
    ? { n: -difference.n, d: difference.d }
    : difference;
  return compareRational(absolute, EDGE_TOLERANCE) <= 0;
};
// Existing receiver contract: canonical RFC 4122 text, version 1..5 and
// variant 8/9/a/b. Format is checked before any semantic comparison.
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_PATTERN = /\p{Cc}/u;

type LineV1 = {
  sessionType: "Race" | "Practice" | "Offline Testing";
  startMs: number;
  endMs: number;
  startGapMs: number;
  endGapMs: number;
  regime: "free" | "traffic" | "caution" | "unknown";
  startMl?: number;
  endMl?: number;
  coastMs?: number;
};

export type ObservationV1 = {
  version: 1 | 2;
  lineV1?: LineV1;
  fuelQuality?: {
    pitRoad: boolean | null;
    refuel: boolean | null;
    resetOrTow: boolean | null;
    driverId: string | null;
    driverChanged: boolean | null;
  };
  capture: { deviceId: string };
  interval: {
    firstSampleAt: string;
    lastSampleAt: string;
    samples: number;
    maxGapSeconds: number;
    unknownSeconds: number;
    edgeBeforeSeconds: number;
    edgeAfterSeconds: number;
  };
  pitRoad?: { value: true; firstAt: string };
  refuel?: {
    observedAddedLitres: number;
    firstAt: string;
    positiveSteps: number;
    resolutionLitres: number;
    maxUndetectedLitres?: number;
  };
  driverNameContinuity?: { value: "unchanged" | "changed" };
  context?: {
    carId: string;
    trackId: number;
    trackName: string;
    trackConfig: string;
    sessionUniqueId?: number;
    sessionNumber?: number;
  };
};

export type ObservationErrorCode =
  | "observation_not_object"
  | "observation_null"
  | "observation_not_json"
  | "observation_too_large"
  | "observation_unknown_key"
  | "observation_missing_key"
  | "observation_invalid_version"
  | "observation_invalid_type"
  | "observation_invalid_integer"
  | "observation_invalid_number"
  | "observation_invalid_timestamp"
  | "observation_invalid_uuid"
  | "observation_invalid_text"
  | "observation_invalid_control"
  | "observation_invalid_enum"
  | "observation_negative_fact"
  | "observation_no_fact"
  | "observation_time_order"
  | "observation_bounds_inconsistent"
  | "observation_max_gap_inconsistent"
  | "observation_unknown_seconds_inconsistent"
  | "observation_fact_outside_interval";

export type ParseLapObservationResult =
  | { ok: true; observation: ObservationV1 }
  | { ok: false; code: ObservationErrorCode; path: string };

export type ClassifyLapObservationInput = {
  /** Raw lap-summary row, or at least its observation and raw row bounds. */
  row: {
    observation?: unknown;
    startedAt?: unknown;
    endedAt?: unknown;
  };
  /** Independently authenticated device UUID from the source envelope. */
  authenticatedDeviceId: unknown;
};

export type ClassifierErrorCode =
  | "row_invalid"
  | "auth_device_invalid"
  | "row_time_invalid"
  | "observation_interval_outside_row"
  | "observation_edge_mismatch";

export type ClassifyLapObservationResult =
  | {
    disposition: "accept";
    code: "observation_accepted";
    path: "observation";
    observation: ObservationV1;
  }
  | {
    disposition: "legacy";
    code: "observation_absent";
    path: "observation";
    observation: null;
  }
  | {
    disposition: "quarantine";
    code: "observation_device_mismatch";
    path: "observation.capture.deviceId";
    observation: null;
  }
  | {
    disposition: "reject";
    code: ObservationErrorCode | ClassifierErrorCode;
    path: string;
    observation: null;
  };

type Failure = { ok: false; code: ObservationErrorCode; path: string };
type ValueResult = { ok: true; value: unknown } | Failure;

const fail = (code: ObservationErrorCode, path: string): Failure => ({
  ok: false,
  code,
  path,
});
const isFailure = (value: unknown): value is Failure =>
  typeof value === "object" && value !== null &&
  (value as { ok?: unknown }).ok === false;

const hasOwn = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const unknownKey = (
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): Failure | null => {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) return fail("observation_unknown_key", path);
  }
  return null;
};

const requiredValue = (
  record: Record<string, unknown>,
  key: string,
  path: string,
): ValueResult => {
  if (!hasOwn(record, key)) return fail("observation_missing_key", path);
  const value = record[key];
  if (value === null) return fail("observation_null", path);
  return { ok: true, value };
};

const optionalValue = (
  record: Record<string, unknown>,
  key: string,
  path: string,
): ValueResult => {
  if (!hasOwn(record, key)) return { ok: true, value: undefined };
  const value = record[key];
  if (value === null) return fail("observation_null", path);
  return { ok: true, value };
};

const numberIn = (
  value: unknown,
  path: string,
  min: number,
  max: number,
): { ok: true; value: number } | Failure => {
  if (typeof value !== "number") return fail("observation_invalid_type", path);
  if (!Number.isFinite(value) || value < min || value > max) {
    return fail("observation_invalid_number", path);
  }
  return { ok: true, value };
};

const integerIn = (
  value: unknown,
  path: string,
  min: number,
  max: number,
): { ok: true; value: number } | Failure => {
  if (typeof value !== "number") return fail("observation_invalid_type", path);
  if (!Number.isFinite(value)) return fail("observation_invalid_number", path);
  if (!Number.isInteger(value) || value < min || value > max) {
    return fail("observation_invalid_integer", path);
  }
  return { ok: true, value };
};

const textIn = (
  value: unknown,
  path: string,
  maxBytes: number,
): { ok: true; value: string } | Failure => {
  if (typeof value !== "string") return fail("observation_invalid_type", path);
  const bytes = new TextEncoder().encode(value).byteLength;
  if (bytes < 1 || bytes > maxBytes) {
    return fail("observation_invalid_text", path);
  }
  if (CONTROL_PATTERN.test(value)) {
    return fail("observation_invalid_control", path);
  }
  return { ok: true, value };
};

const uuidIn = (
  value: unknown,
  path: string,
): { ok: true; value: string } | Failure => {
  if (typeof value !== "string") return fail("observation_invalid_type", path);
  if (!UUID_PATTERN.test(value)) return fail("observation_invalid_uuid", path);
  return { ok: true, value };
};

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const daysInMonth = (year: number, month: number): number => {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
};

/** Days since 1970-01-01, Howard Hinnant's civil-date algorithm. */
const daysFromCivil = (year: number, month: number, day: number): bigint => {
  const y = BigInt(month <= 2 ? year - 1 : year);
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yoe = y - era * 400n;
  const mp = BigInt(month + (month > 2 ? -3 : 9));
  const doy = (153n * mp + 2n) / 5n + BigInt(day) - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146097n + doe - 719468n;
};

/**
 * Exact UTC nanoseconds since 1970-01-01T00:00:00Z.
 *
 * No `Date.parse`: it truncates to milliseconds and would collapse a 100 ns
 * ordering change. Fraction digits 0..7 are accepted and preserved on the raw
 * output; years are bounded to 1970..9999 and only `Z` is UTC.
 */
const parseTimestampNs = (value: string): bigint | null => {
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1970 || year > 9999 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const fraction = match[7] ?? "";
  const fractionNs = fraction.length === 0
    ? 0n
    : BigInt(fraction.padEnd(9, "0"));
  const days = daysFromCivil(year, month, day);
  const seconds = ((days * 24n + BigInt(hour)) * 60n + BigInt(minute)) * 60n +
    BigInt(second);
  return seconds * 1_000_000_000n + fractionNs;
};

const timestampIn = (
  value: unknown,
  path: string,
): { ok: true; value: bigint } | Failure => {
  if (typeof value !== "string") return fail("observation_invalid_type", path);
  const parsed = parseTimestampNs(value);
  if (parsed === null) return fail("observation_invalid_timestamp", path);
  return { ok: true, value: parsed };
};

const parseCapture = (value: unknown): ObservationV1["capture"] | Failure => {
  if (!isRecord(value)) {
    return fail("observation_invalid_type", "observation.capture");
  }
  const extra = unknownKey(value, ["deviceId"], "observation.capture");
  if (extra) return extra;
  const device = requiredValue(
    value,
    "deviceId",
    "observation.capture.deviceId",
  );
  if (device.ok === false) return device;
  const uuid = uuidIn(device.value, "observation.capture.deviceId");
  if (uuid.ok === false) return uuid;
  return { deviceId: uuid.value };
};

const parseInterval = (value: unknown): ObservationV1["interval"] | Failure => {
  if (!isRecord(value)) {
    return fail("observation_invalid_type", "observation.interval");
  }
  const extra = unknownKey(value, [
    "firstSampleAt",
    "lastSampleAt",
    "samples",
    "maxGapSeconds",
    "unknownSeconds",
    "edgeBeforeSeconds",
    "edgeAfterSeconds",
  ], "observation.interval");
  if (extra) return extra;

  const first = requiredValue(
    value,
    "firstSampleAt",
    "observation.interval.firstSampleAt",
  );
  if (first.ok === false) return first;
  const firstAt = timestampIn(
    first.value,
    "observation.interval.firstSampleAt",
  );
  if (firstAt.ok === false) return firstAt;

  const last = requiredValue(
    value,
    "lastSampleAt",
    "observation.interval.lastSampleAt",
  );
  if (last.ok === false) return last;
  const lastAt = timestampIn(last.value, "observation.interval.lastSampleAt");
  if (lastAt.ok === false) return lastAt;

  const samples = requiredValue(
    value,
    "samples",
    "observation.interval.samples",
  );
  if (samples.ok === false) return samples;
  const sampleCount = integerIn(
    samples.value,
    "observation.interval.samples",
    1,
    OBSERVATION_V1_MAX_SAMPLES,
  );
  if (sampleCount.ok === false) return sampleCount;

  const maxGap = requiredValue(
    value,
    "maxGapSeconds",
    "observation.interval.maxGapSeconds",
  );
  if (maxGap.ok === false) return maxGap;
  const maxGapValue = numberIn(
    maxGap.value,
    "observation.interval.maxGapSeconds",
    0,
    OBSERVATION_V1_MAX_SECONDS,
  );
  if (maxGapValue.ok === false) return maxGapValue;

  const unknown = requiredValue(
    value,
    "unknownSeconds",
    "observation.interval.unknownSeconds",
  );
  if (unknown.ok === false) return unknown;
  const unknownValue = numberIn(
    unknown.value,
    "observation.interval.unknownSeconds",
    0,
    OBSERVATION_V1_MAX_SECONDS,
  );
  if (unknownValue.ok === false) return unknownValue;

  const edgeBefore = requiredValue(
    value,
    "edgeBeforeSeconds",
    "observation.interval.edgeBeforeSeconds",
  );
  if (edgeBefore.ok === false) return edgeBefore;
  const edgeBeforeValue = numberIn(
    edgeBefore.value,
    "observation.interval.edgeBeforeSeconds",
    0,
    OBSERVATION_V1_MAX_SECONDS,
  );
  if (edgeBeforeValue.ok === false) return edgeBeforeValue;

  const edgeAfter = requiredValue(
    value,
    "edgeAfterSeconds",
    "observation.interval.edgeAfterSeconds",
  );
  if (edgeAfter.ok === false) return edgeAfter;
  const edgeAfterValue = numberIn(
    edgeAfter.value,
    "observation.interval.edgeAfterSeconds",
    0,
    OBSERVATION_V1_MAX_SECONDS,
  );
  if (edgeAfterValue.ok === false) return edgeAfterValue;

  if (lastAt.value < firstAt.value) {
    return fail("observation_time_order", "observation.interval.firstSampleAt");
  }

  const spanNs = lastAt.value - firstAt.value;
  const count = sampleCount.value;
  const span: Rational = { n: spanNs, d: 1_000_000_000n };
  const maxGapExact = rationalOf(maxGapValue.value);
  const edgeBeforeExact = rationalOf(edgeBeforeValue.value);
  const edgeAfterExact = rationalOf(edgeAfterValue.value);
  if (count === 1) {
    if (spanNs !== 0n) {
      return fail(
        "observation_bounds_inconsistent",
        "observation.interval.samples",
      );
    }
    if (maxGapValue.value !== 0) {
      return fail(
        "observation_max_gap_inconsistent",
        "observation.interval.maxGapSeconds",
      );
    }
  } else {
    if (spanNs <= 0n) {
      return fail(
        "observation_bounds_inconsistent",
        "observation.interval.samples",
      );
    }
    const maxGapBudget: Rational = {
      n: maxGapExact.n * BigInt(count - 1),
      d: maxGapExact.d,
    };
    if (compareRational(maxGapBudget, span) < 0) {
      return fail(
        "observation_max_gap_inconsistent",
        "observation.interval.maxGapSeconds",
      );
    }
    if (compareRational(maxGapExact, span) > 0) {
      return fail(
        "observation_max_gap_inconsistent",
        "observation.interval.maxGapSeconds",
      );
    }
  }

  const edges = addRational(edgeBeforeExact, edgeAfterExact);
  const lowerUnknown = compareRational(maxGapExact, ONE_SECOND) > 0
    ? addRational(edges, maxGapExact)
    : edges;
  const unknownExact = rationalOf(unknownValue.value);
  if (compareRational(unknownExact, lowerUnknown) < 0) {
    return fail(
      "observation_unknown_seconds_inconsistent",
      "observation.interval.unknownSeconds",
    );
  }
  const upperUnknown = addRational(span, edges);
  if (compareRational(unknownExact, upperUnknown) > 0) {
    return fail(
      "observation_unknown_seconds_inconsistent",
      "observation.interval.unknownSeconds",
    );
  }

  return {
    firstSampleAt: first.value as string,
    lastSampleAt: last.value as string,
    samples: count,
    maxGapSeconds: maxGapValue.value,
    unknownSeconds: unknownValue.value,
    edgeBeforeSeconds: edgeBeforeValue.value,
    edgeAfterSeconds: edgeAfterValue.value,
  };
};

const factTimestamp = (
  value: unknown,
  path: string,
  firstNs: bigint,
  lastNs: bigint,
): { ok: true; value: string } | Failure => {
  if (typeof value !== "string") return fail("observation_invalid_type", path);
  const parsed = parseTimestampNs(value);
  if (parsed === null) return fail("observation_invalid_timestamp", path);
  if (parsed < firstNs || parsed > lastNs) {
    return fail("observation_fact_outside_interval", path);
  }
  return { ok: true, value };
};

const parsePitRoad = (
  value: unknown,
  firstNs: bigint,
  lastNs: bigint,
): ObservationV1["pitRoad"] | Failure => {
  if (!isRecord(value)) {
    return fail("observation_invalid_type", "observation.pitRoad");
  }
  const extra = unknownKey(value, ["value", "firstAt"], "observation.pitRoad");
  if (extra) return extra;

  const flag = requiredValue(value, "value", "observation.pitRoad.value");
  if (flag.ok === false) return flag;
  if (flag.value === false || flag.value === 0) {
    return fail("observation_negative_fact", "observation.pitRoad.value");
  }
  if (flag.value !== true) {
    return fail("observation_invalid_type", "observation.pitRoad.value");
  }

  const first = requiredValue(value, "firstAt", "observation.pitRoad.firstAt");
  if (first.ok === false) return first;
  const firstAt = factTimestamp(
    first.value,
    "observation.pitRoad.firstAt",
    firstNs,
    lastNs,
  );
  if (firstAt.ok === false) return firstAt;
  return { value: true, firstAt: firstAt.value };
};

const parseRefuel = (
  value: unknown,
  firstNs: bigint,
  lastNs: bigint,
): ObservationV1["refuel"] | Failure => {
  if (!isRecord(value)) {
    return fail("observation_invalid_type", "observation.refuel");
  }
  const extra = unknownKey(
    value,
    [
      "observedAddedLitres",
      "firstAt",
      "positiveSteps",
      "resolutionLitres",
      "maxUndetectedLitres",
    ],
    "observation.refuel",
  );
  if (extra) return extra;

  const litres = requiredValue(
    value,
    "observedAddedLitres",
    "observation.refuel.observedAddedLitres",
  );
  if (litres.ok === false) return litres;
  if (typeof litres.value !== "number") {
    return fail(
      "observation_invalid_type",
      "observation.refuel.observedAddedLitres",
    );
  }
  if (!Number.isFinite(litres.value)) {
    return fail(
      "observation_invalid_number",
      "observation.refuel.observedAddedLitres",
    );
  }
  if (litres.value <= 0) {
    return fail(
      "observation_negative_fact",
      "observation.refuel.observedAddedLitres",
    );
  }
  if (litres.value > 300) {
    return fail(
      "observation_invalid_number",
      "observation.refuel.observedAddedLitres",
    );
  }

  const first = requiredValue(value, "firstAt", "observation.refuel.firstAt");
  if (first.ok === false) return first;
  const firstAt = factTimestamp(
    first.value,
    "observation.refuel.firstAt",
    firstNs,
    lastNs,
  );
  if (firstAt.ok === false) return firstAt;

  const steps = requiredValue(
    value,
    "positiveSteps",
    "observation.refuel.positiveSteps",
  );
  if (steps.ok === false) return steps;
  const stepCount = integerIn(
    steps.value,
    "observation.refuel.positiveSteps",
    1,
    10_000,
  );
  if (stepCount.ok === false) return stepCount;

  const resolution = requiredValue(
    value,
    "resolutionLitres",
    "observation.refuel.resolutionLitres",
  );
  if (resolution.ok === false) return resolution;
  const resolutionValue = numberIn(
    resolution.value,
    "observation.refuel.resolutionLitres",
    0.001,
    1,
  );
  if (resolutionValue.ok === false) return resolutionValue;

  const refuel: NonNullable<ObservationV1["refuel"]> = {
    observedAddedLitres: litres.value,
    firstAt: firstAt.value,
    positiveSteps: stepCount.value,
    resolutionLitres: resolutionValue.value,
  };

  const maxUndetected = optionalValue(
    value,
    "maxUndetectedLitres",
    "observation.refuel.maxUndetectedLitres",
  );
  if (maxUndetected.ok === false) return maxUndetected;
  if (maxUndetected.value !== undefined) {
    const bound = numberIn(
      maxUndetected.value,
      "observation.refuel.maxUndetectedLitres",
      resolutionValue.value,
      300,
    );
    if (bound.ok === false) return bound;
    refuel.maxUndetectedLitres = bound.value;
  }
  return refuel;
};

const parseDriverNameContinuity = (
  value: unknown,
): ObservationV1["driverNameContinuity"] | Failure => {
  if (!isRecord(value)) {
    return fail("observation_invalid_type", "observation.driverNameContinuity");
  }
  const extra = unknownKey(
    value,
    ["value"],
    "observation.driverNameContinuity",
  );
  if (extra) return extra;

  const continuity = requiredValue(
    value,
    "value",
    "observation.driverNameContinuity.value",
  );
  if (continuity.ok === false) return continuity;
  if (continuity.value !== "unchanged" && continuity.value !== "changed") {
    return fail(
      "observation_invalid_enum",
      "observation.driverNameContinuity.value",
    );
  }
  return { value: continuity.value };
};

const parseContext = (value: unknown): ObservationV1["context"] | Failure => {
  if (!isRecord(value)) {
    return fail("observation_invalid_type", "observation.context");
  }
  const extra = unknownKey(
    value,
    [
      "carId",
      "trackId",
      "trackName",
      "trackConfig",
      "sessionUniqueId",
      "sessionNumber",
    ],
    "observation.context",
  );
  if (extra) return extra;

  const car = requiredValue(value, "carId", "observation.context.carId");
  if (car.ok === false) return car;
  const carId = textIn(car.value, "observation.context.carId", 64);
  if (carId.ok === false) return carId;

  const track = requiredValue(value, "trackId", "observation.context.trackId");
  if (track.ok === false) return track;
  const trackId = integerIn(
    track.value,
    "observation.context.trackId",
    1,
    2_147_483_647,
  );
  if (trackId.ok === false) return trackId;

  const name = requiredValue(
    value,
    "trackName",
    "observation.context.trackName",
  );
  if (name.ok === false) return name;
  const trackName = textIn(name.value, "observation.context.trackName", 128);
  if (trackName.ok === false) return trackName;

  const config = requiredValue(
    value,
    "trackConfig",
    "observation.context.trackConfig",
  );
  if (config.ok === false) return config;
  const trackConfig = textIn(
    config.value,
    "observation.context.trackConfig",
    128,
  );
  if (trackConfig.ok === false) return trackConfig;

  const context: NonNullable<ObservationV1["context"]> = {
    carId: carId.value,
    trackId: trackId.value,
    trackName: trackName.value,
    trackConfig: trackConfig.value,
  };

  const sessionUniqueId = optionalValue(
    value,
    "sessionUniqueId",
    "observation.context.sessionUniqueId",
  );
  if (sessionUniqueId.ok === false) return sessionUniqueId;
  if (sessionUniqueId.value !== undefined) {
    const parsed = integerIn(
      sessionUniqueId.value,
      "observation.context.sessionUniqueId",
      0,
      2_147_483_647,
    );
    if (parsed.ok === false) return parsed;
    context.sessionUniqueId = parsed.value;
  }

  const sessionNumber = optionalValue(
    value,
    "sessionNumber",
    "observation.context.sessionNumber",
  );
  if (sessionNumber.ok === false) return sessionNumber;
  if (sessionNumber.value !== undefined) {
    const parsed = integerIn(
      sessionNumber.value,
      "observation.context.sessionNumber",
      0,
      1000,
    );
    if (parsed.ok === false) return parsed;
    context.sessionNumber = parsed.value;
  }

  return context;
};

/**
 * Parse one `payload.lapSummaries[i].observation` value.
 *
 * The returned object is a fresh allowlisted copy. Original strings, including
 * UUID case and timestamp precision, are preserved. `undefined` is not an
 * observation; the classifier treats an absent row property as legacy.
 */
export function parseLapObservation(value: unknown): ParseLapObservationResult {
  if (value === undefined) return fail("observation_not_object", "observation");
  if (value === null) return fail("observation_null", "observation");
  if (!isRecord(value)) return fail("observation_not_object", "observation");

  let json: string | undefined;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      return fail("observation_not_json", "observation");
    }
    json = serialized;
  } catch {
    return fail("observation_not_json", "observation");
  }
  if (new TextEncoder().encode(json).byteLength > OBSERVATION_V1_MAX_BYTES) {
    return fail("observation_too_large", "observation");
  }

  const extra = unknownKey(
    value,
    [
      "version",
      "capture",
      "interval",
      "pitRoad",
      "refuel",
      "driverNameContinuity",
      "context",
      ...(value.version === 2 ? ["fuelQuality", "lineV1"] : []),
    ],
    "observation",
  );
  if (extra) return extra;

  const version = requiredValue(value, "version", "observation.version");
  if (version.ok === false) return version;
  if (version.value !== OBSERVATION_V1_VERSION && version.value !== 2) {
    return fail("observation_invalid_version", "observation.version");
  }

  const capture = requiredValue(value, "capture", "observation.capture");
  if (capture.ok === false) return capture;
  const parsedCapture = parseCapture(capture.value);
  if (isFailure(parsedCapture)) return parsedCapture;

  const interval = requiredValue(value, "interval", "observation.interval");
  if (interval.ok === false) return interval;
  const parsedInterval = parseInterval(interval.value);
  if (isFailure(parsedInterval)) return parsedInterval;

  const factKeys = [
    "pitRoad",
    "refuel",
    "driverNameContinuity",
    "context",
  ] as const;
  if (!factKeys.some((key) => hasOwn(value, key))) {
    return fail("observation_no_fact", "observation");
  }

  const firstNs = parseTimestampNs(parsedInterval.firstSampleAt);
  const lastNs = parseTimestampNs(parsedInterval.lastSampleAt);
  if (firstNs === null || lastNs === null) {
    return fail("observation_invalid_timestamp", "observation.interval");
  }

  const observation: ObservationV1 = {
    version: version.value,
    capture: parsedCapture,
    interval: parsedInterval,
  };

  if (hasOwn(value, "pitRoad")) {
    const pitRoad = requiredValue(value, "pitRoad", "observation.pitRoad");
    if (pitRoad.ok === false) return pitRoad;
    const parsed = parsePitRoad(pitRoad.value, firstNs, lastNs);
    if (isFailure(parsed)) return parsed;
    observation.pitRoad = parsed;
  }

  if (hasOwn(value, "refuel")) {
    const refuel = requiredValue(value, "refuel", "observation.refuel");
    if (refuel.ok === false) return refuel;
    const parsed = parseRefuel(refuel.value, firstNs, lastNs);
    if (isFailure(parsed)) return parsed;
    observation.refuel = parsed;
  }

  if (hasOwn(value, "driverNameContinuity")) {
    const continuity = requiredValue(
      value,
      "driverNameContinuity",
      "observation.driverNameContinuity",
    );
    if (continuity.ok === false) return continuity;
    const parsed = parseDriverNameContinuity(continuity.value);
    if (isFailure(parsed)) return parsed;
    observation.driverNameContinuity = parsed;
  }

  if (hasOwn(value, "context")) {
    const context = requiredValue(value, "context", "observation.context");
    if (context.ok === false) return context;
    const parsed = parseContext(context.value);
    if (isFailure(parsed)) return parsed;
    observation.context = parsed;
  }

  if (hasOwn(value, "fuelQuality")) {
    const quality = value.fuelQuality;
    const path = "observation.fuelQuality";
    if (!isRecord(quality)) return fail("observation_invalid_type", path);
    const keys = ["pitRoad", "refuel", "resetOrTow", "driverId", "driverChanged"];
    const extra = unknownKey(quality, keys, path);
    if (extra) return extra;
    for (const key of keys) {
      if (!hasOwn(quality, key)) return fail("observation_missing_key", `${path}.${key}`);
      const raw = quality[key];
      if (raw === null) continue;
      if (key === "driverId") {
        const parsed = textIn(raw, `${path}.${key}`, 128);
        if (parsed.ok === false) return parsed;
      } else if (typeof raw !== "boolean") return fail("observation_invalid_type", `${path}.${key}`);
    }
    observation.fuelQuality = {
      pitRoad: quality.pitRoad as boolean | null,
      refuel: quality.refuel as boolean | null,
      resetOrTow: quality.resetOrTow as boolean | null,
      driverId: quality.driverId as string | null,
      driverChanged: quality.driverChanged as boolean | null,
    };
    // A reported gap cannot be promoted to an interval-wide negative fact.
    if (parsedInterval.maxGapSeconds > 1 &&
      keys.some((key) => quality[key] === false)) {
      return fail("observation_bounds_inconsistent", path);
    }
    if ((observation.pitRoad && quality.pitRoad === false) ||
      (observation.refuel && quality.refuel === false) ||
      (quality.driverChanged === true && quality.driverId !== null)) {
      return fail("observation_bounds_inconsistent", path);
    }
  }
  if (hasOwn(value, "lineV1")) {
    const line = parseLineV1(value.lineV1);
    if (isFailure(line)) return line;
    observation.lineV1 = line;
  }
  return { ok: true, observation };
}

// Validate the wire facts, not eligibility for training. Sim-clock passages
// are independent of UTC sample edges and the legacy tank readings.
function parseLineV1(raw: unknown): LineV1 | Failure {
  const path = "observation.lineV1";
  if (!isRecord(raw)) return fail("observation_invalid_type", path);
  const required = ["sessionType", "startMs", "endMs", "startGapMs", "endGapMs", "regime"];
  const extra = unknownKey(raw, [...required, "startMl", "endMl", "coastMs"], path);
  if (extra) return extra;
  for (const key of required) {
    if (!hasOwn(raw, key)) return fail("observation_missing_key", `${path}.${key}`);
  }
  const { sessionType, regime } = raw;
  if (sessionType !== "Race" && sessionType !== "Practice" && sessionType !== "Offline Testing") {
    return fail("observation_invalid_enum", `${path}.sessionType`);
  }
  if (regime !== "free" && regime !== "traffic" && regime !== "caution" && regime !== "unknown") {
    return fail("observation_invalid_enum", `${path}.regime`);
  }
  const start = integerIn(raw.startMs, `${path}.startMs`, 0, 2147483647);
  if (start.ok === false) return start;
  const end = integerIn(raw.endMs, `${path}.endMs`, 0, 2147483647);
  if (end.ok === false) return end;
  const duration = end.value - start.value;
  if (duration < 1000 || duration > 1800000) return fail("observation_bounds_inconsistent", path);
  const before = integerIn(raw.startGapMs, `${path}.startGapMs`, 1, 250);
  if (before.ok === false) return before;
  const after = integerIn(raw.endGapMs, `${path}.endGapMs`, 1, 250);
  if (after.ok === false) return after;
  const line: LineV1 = {
    sessionType, startMs: start.value, endMs: end.value,
    startGapMs: before.value, endGapMs: after.value, regime,
  };
  if (hasOwn(raw, "startMl") || hasOwn(raw, "endMl")) {
    if (!hasOwn(raw, "startMl") || !hasOwn(raw, "endMl")) return fail("observation_missing_key", path);
    const initial = integerIn(raw.startMl, `${path}.startMl`, 0, 250000);
    if (initial.ok === false) return initial;
    const final = integerIn(raw.endMl, `${path}.endMl`, 0, 250000);
    if (final.ok === false) return final;
    const used = initial.value - final.value;
    if (used < 200 || used > 15000) return fail("observation_bounds_inconsistent", path);
    line.startMl = initial.value;
    line.endMl = final.value;
  }
  if (hasOwn(raw, "coastMs")) {
    const coast = integerIn(raw.coastMs, `${path}.coastMs`, 0, duration);
    if (coast.ok === false) return coast;
    line.coastMs = coast.value;
  }
  return line;
}

const reject = (
  code: ObservationErrorCode | ClassifierErrorCode,
  path: string,
): ClassifyLapObservationResult => ({
  disposition: "reject",
  code,
  path,
  observation: null,
});

/**
 * Decide one measurement row. The result is row-scoped: it contains no
 * `coreAccepted` or frame-level boolean. A future caller may keep processing
 * the V3 core frame and its other rows after a `quarantine` or `reject`.
 *
 * Precedence:
 *  1. absent observation property -> legacy (no auth/owner/history claim);
 *  2. malformed observation -> reject, never legacy;
 *  3. observed row with malformed/missing authenticated device -> reject;
 *  4. valid device mismatch -> quarantine (no insert/update/P1 for this row);
 *  5. valid match + valid raw row bounds/edges -> accept.
 */
export function classifyLapObservation(
  input: ClassifyLapObservationInput,
): ClassifyLapObservationResult {
  const inputRecord = isRecord(input) ? input : null;
  const row = inputRecord && isRecord(inputRecord.row) ? inputRecord.row : null;
  if (row === null) return reject("row_invalid", "row");

  if (!hasOwn(row, "observation")) {
    return {
      disposition: "legacy",
      code: "observation_absent",
      path: "observation",
      observation: null,
    };
  }

  const parsed = parseLapObservation(row.observation);
  if (parsed.ok === false) return reject(parsed.code, parsed.path);

  const auth = inputRecord?.authenticatedDeviceId;
  if (typeof auth !== "string" || !UUID_PATTERN.test(auth)) {
    return reject("auth_device_invalid", "authenticatedDeviceId");
  }

  if (
    parsed.observation.capture.deviceId.toLowerCase() !== auth.toLowerCase()
  ) {
    return {
      disposition: "quarantine",
      code: "observation_device_mismatch",
      path: "observation.capture.deviceId",
      observation: null,
    };
  }

  const startedValue = row.startedAt;
  const endedValue = row.endedAt;
  if (typeof startedValue !== "string") {
    return reject("row_time_invalid", "row.startedAt");
  }
  if (typeof endedValue !== "string") {
    return reject("row_time_invalid", "row.endedAt");
  }
  const startedNs = parseTimestampNs(startedValue);
  if (startedNs === null) return reject("row_time_invalid", "row.startedAt");
  const endedNs = parseTimestampNs(endedValue);
  if (endedNs === null) return reject("row_time_invalid", "row.endedAt");
  if (endedNs < startedNs) return reject("row_time_invalid", "row.endedAt");

  const firstNs = parseTimestampNs(parsed.observation.interval.firstSampleAt);
  const lastNs = parseTimestampNs(parsed.observation.interval.lastSampleAt);
  if (firstNs === null) {
    return reject(
      "observation_invalid_timestamp",
      "observation.interval.firstSampleAt",
    );
  }
  if (lastNs === null) {
    return reject(
      "observation_invalid_timestamp",
      "observation.interval.lastSampleAt",
    );
  }
  if (firstNs < startedNs) {
    return reject(
      "observation_interval_outside_row",
      "observation.interval.firstSampleAt",
    );
  }
  if (lastNs > endedNs) {
    return reject(
      "observation_interval_outside_row",
      "observation.interval.lastSampleAt",
    );
  }

  if (
    !edgeWithinTolerance(
      parsed.observation.interval.edgeBeforeSeconds,
      firstNs - startedNs,
    )
  ) {
    return reject(
      "observation_edge_mismatch",
      "observation.interval.edgeBeforeSeconds",
    );
  }
  if (
    !edgeWithinTolerance(
      parsed.observation.interval.edgeAfterSeconds,
      endedNs - lastNs,
    )
  ) {
    return reject(
      "observation_edge_mismatch",
      "observation.interval.edgeAfterSeconds",
    );
  }

  return {
    disposition: "accept",
    code: "observation_accepted",
    path: "observation",
    observation: parsed.observation,
  };
}
