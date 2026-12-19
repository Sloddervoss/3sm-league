import { exact, type Fields, utc } from "../_shared/pitVisitV1.ts";

const keys = [
  "visitUid",
  "revision",
  "transportSessionId",
  "observedSessionId",
  "segmentId",
  "currentDriverId",
  "carId",
  "trackId",
  "trackConfig",
  "playerCarIdx",
  "connectorVersion",
  "policyVersion",
  "policyUpdatedAt",
  "sessionType",
  "sessionState",
  "isInCar",
  "isStartSequence",
  "entry",
  "exit",
  "laneSeconds",
  "standingSeconds",
  "stretchSeconds",
  "jumped",
  "skipped",
];
export const versionPattern = /^\d{1,5}(\.\d{1,5}){3}$/;
const matches = (v: unknown, pattern: RegExp) =>
  typeof v === "string" && pattern.test(v);
const text = (v: unknown) =>
  typeof v === "string" && v.trim() === v && [...v].length <= 120 &&
  v.length > 0 && !/[\p{Cc}\p{Cs}]/u.test(v);
const range = (n: unknown, max: number): n is number =>
  typeof n === "number" && n >= 0 && n <= max;
export const scaled = (n: unknown, max: number, places: number): n is number =>
  range(n, max) && Number(n.toFixed(places)) === n;

// Compare decimal coefficient and scale before and after the JSON number
// round trip. Neither underflow nor an almost-integer may become evidence.
function decimal(raw: string) {
  const [mantissa, exponent = "0"] = raw.toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = (whole + fraction).replace(/^-/, "").replace(/^0+/, "");
  if (!digits) return "0";
  const coefficient = digits.replace(/0+$/, "");
  return coefficient + "e" +
    (Number(exponent) - fraction.length + digits.length - coefficient.length);
}

// JSON.parse checks grammar first. Scan valid tokens, not raw substrings:
// braces in strings are inert and escaped keys compare by decoded value.
export function strictJson(raw: string): unknown {
  const value = JSON.parse(raw);
  const stack: Set<string>[] = [];
  let valid = true;
  for (
    const [token] of raw.matchAll(
      /"(?:[^"\\]|\\.)*"\s*:?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    )
  ) {
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      const current = stack[stack.length - 1];
      if (current.has(key)) throw new SyntaxError("invalid_json");
      current.add(key);
    } else if (!token.startsWith('"')) {
      const n = Number(token);
      if (!Number.isFinite(n) || decimal(token) !== decimal(String(n))) {
        valid = false;
      }
    }
  }
  return valid ? value : null;
}

type Boundary = {
  capturedAt: string;
  sessionTimeSeconds: number;
  lapDistancePct: number;
  onPitRoad: boolean;
};
function boundary(v: unknown, entry: boolean): v is Boundary {
  return exact(v, [
    "capturedAt",
    "sessionTimeSeconds",
    "lapDistancePct",
    "onPitRoad",
  ]) && utc(v.capturedAt) && range(v.sessionTimeSeconds, 604800) &&
    scaled(v.lapDistancePct, 1, 5) && v.onPitRoad === entry;
}

export function validVisitContext(v: Fields) {
  const session = typeof v.observedSessionId === "string" &&
    /^sim-(?:sub|event|uid)([1-9]\d{0,9})-s(0|[1-9]\d{0,3})$/.exec(
      v.observedSessionId,
    );
  if (
    !session || Number(session[1]) > 2147483647 || Number(session[2]) > 1000 ||
    !matches(
      v.visitUid,
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    ) || v.revision !== 1 ||
    !matches(v.transportSessionId, /^simhub-[0-9a-f]{32}$/) ||
    !matches(v.segmentId, /^seg-[0-9a-f]{12}$/) ||
    !matches(v.connectorVersion, versionPattern) ||
    (v.policyVersion !== 1 && v.policyVersion !== 2) || !utc(v.policyUpdatedAt)
  ) return false;
  return true;
}

// Throws only for invalid JSON. Retention and current authorization are
// evaluated by the store transaction, never inferred from client metadata.
export function parsePitVisit(raw: string, nowMs = Date.now()): Fields | null {
  const v = strictJson(raw);
  if (!exact(v, keys) || !validVisitContext(v)) return null;
  if (
    !text(v.currentDriverId) || !text(v.carId) ||
    (v.trackConfig !== null && !text(v.trackConfig)) ||
    !scaled(v.trackId, 2147483647, 0) || v.trackId === 0 ||
    !scaled(v.playerCarIdx, 127, 0) ||
    !utc(v.policyUpdatedAt) || v.sessionType !== "Race" ||
    v.sessionState !== "racing" || v.isInCar !== true ||
    v.isStartSequence !== false || v.jumped !== false || v.skipped !== null
  ) return null;
  const { entry, exit, laneSeconds, standingSeconds, stretchSeconds } = v;
  const latest = new Date(nowMs + 60000).toISOString().replace("Z", "000Z");
  if (
    !boundary(entry, true) || !boundary(exit, false) ||
    v.policyUpdatedAt > entry.capturedAt ||
    entry.capturedAt >= exit.capturedAt || exit.capturedAt > latest ||
    entry.lapDistancePct % 1 === exit.lapDistancePct % 1 ||
    !scaled(laneSeconds, 300, 3) || laneSeconds < 3 ||
    !scaled(standingSeconds, 180, 3) || standingSeconds >= laneSeconds ||
    (stretchSeconds !== null &&
      (!scaled(stretchSeconds, 300, 3) || stretchSeconds <= 0 ||
        stretchSeconds >= laneSeconds))
  ) return null;
  // Compare canonical decimal sim times exactly at the inclusive tolerance.
  const times = [
    exit.sessionTimeSeconds,
    entry.sessionTimeSeconds,
    laneSeconds,
    0.000501,
  ].map((n) => decimal(String(n)).split("e"));
  const scale = Math.min(...times.map(([, e]) => Number(e ?? 0)));
  const [end, start, lane, tolerance] = times.map(([c, e]) =>
    BigInt(c) * 10n ** BigInt(Number(e ?? 0) - scale)
  );
  const diff = end - start - lane;
  return diff >= -tolerance && diff <= tolerance ? v : null;
}
