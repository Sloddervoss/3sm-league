import { exact, type Fields, utc } from "../_shared/pitVisitV1.ts";
import {
  scaled,
  strictJson,
  validVisitContext,
} from "../simhub-pit-visits-v1/parse.ts";

const keys = [
  "visitUid",
  "revision",
  "kind",
  "connectorVersion",
  "policyVersion",
  "policyUpdatedAt",
  "transportSessionId",
  "observedSessionId",
  "segmentId",
  "entryAt",
  "exitAt",
  "facts",
];
function stop(f: unknown) {
  return exact(f, [
    "waitingSeconds",
    "stallStandingSeconds",
    "unknownStandingSeconds",
    "fuelBeforeLitres",
    "fuelAfterLitres",
  ]) &&
    scaled(f.waitingSeconds, 320, 3) &&
    scaled(f.stallStandingSeconds, 320, 3) &&
    scaled(f.unknownStandingSeconds, 320, 3) &&
    (f.fuelBeforeLitres === null || scaled(f.fuelBeforeLitres, 250, 3)) &&
    (f.fuelAfterLitres === null || scaled(f.fuelAfterLitres, 250, 3));
}
// All input nanounit counts fit safe integers. Use exact ratios for the
// interpolations: even a one-microsecond UTC boundary matters for consent.
const nano = (n: number) => BigInt(Math.round(n * 1e9));
const micros = (s: string) =>
  BigInt(Date.parse(s)) * 1000n + BigInt(s.slice(-4, -1));
const forward = (lo: bigint, hi: bigint) =>
  (hi - lo + 1000000000n) % 1000000000n;
function point(p: unknown) {
  if (
    !exact(p, ["capturedAt", "sessionTimeSeconds", "lapDistancePct"]) ||
    !utc(p.capturedAt) || !scaled(p.sessionTimeSeconds, 2147483, 9) ||
    !scaled(p.lapDistancePct, .999999999, 9)
  ) return null;
  return {
    time: micros(p.capturedAt),
    sim: nano(p.sessionTimeSeconds),
    pct: nano(p.lapDistancePct),
  };
}
function crossing(bracket: unknown, pct: unknown) {
  if (
    !exact(bracket, ["lo", "hi"]) || !scaled(pct, .995, 3) ||
    nano(pct) % 5000000n !== 0n
  ) return null;
  const lo = point(bracket.lo), hi = point(bracket.hi);
  if (!lo || !hi) return null;
  const dt = hi.sim - lo.sim,
    wall = hi.time - lo.time,
    span = forward(lo.pct, hi.pct),
    offset = forward(lo.pct, nano(pct));
  if (
    dt <= 0n || dt > 250000000n || wall <= 0n || wall > 1000000n ||
    span > 20000000n || offset === 0n || offset > span
  ) return null;
  return {
    lo,
    hi,
    span,
    sim: lo.sim * span + dt * offset,
    time: lo.time * span + wall * offset,
  };
}
function gate(
  f: unknown,
  epoch: string,
  entry: string,
  exit: string,
  latest: string,
) {
  if (
    !exact(f, [
      "gateVersion",
      "direction",
      "quality",
      "aPct",
      "bPct",
      "a",
      "b",
      "pitSegmentSeconds",
      "normalSegmentSeconds",
      "referenceCount",
    ]) || f.gateVersion !== "trace-grid-1" || f.direction !== "forward" ||
    f.quality !== "provisional" || f.aPct === f.bPct ||
    !scaled(f.pitSegmentSeconds, 600, 3) || !f.pitSegmentSeconds ||
    !scaled(f.referenceCount, 12, 0) ||
    (f.referenceCount < 3
      ? f.normalSegmentSeconds !== null
      : (!scaled(f.normalSegmentSeconds, 600, 3) || !f.normalSegmentSeconds))
  ) return false;
  const a = crossing(f.a, f.aPct), b = crossing(f.b, f.bPct);
  if (
    !a || !b || a.lo.time < micros(epoch) || b.hi.time > micros(latest) ||
    a.time >= micros(entry) * a.span || b.time <= micros(exit) * b.span ||
    a.hi.sim >= b.lo.sim || a.hi.time >= b.lo.time
  ) return false;
  const scale = a.span * b.span, delta = b.sim * a.span - a.sim * b.span;
  const diff = delta - nano(f.pitSegmentSeconds) * scale;
  return diff >= -3000000n * scale && diff <= 3000000n * scale;
}
// Only the locked parent can establish standing total and sim entry/exit.
export function parsePitFact(raw: string, nowMs = Date.now()): Fields | null {
  const v = strictJson(raw);
  const latest = new Date(nowMs + 60000).toISOString().replace("Z", "000Z");
  if (
    !exact(v, keys) || !validVisitContext(v) || !utc(v.policyUpdatedAt) ||
    !utc(v.entryAt) || !utc(v.exitAt) || v.policyUpdatedAt > v.entryAt ||
    v.entryAt >= v.exitAt || v.exitAt > latest
  ) return null;
  if (v.kind === "stop") return stop(v.facts) ? v : null;
  return v.kind === "gate" &&
      gate(v.facts, v.policyUpdatedAt, v.entryAt, v.exitAt, latest)
    ? v
    : null;
}
