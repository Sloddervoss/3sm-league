import { median } from "./fuelModel";
import type { TyreCorner } from "./tyreWear";

const corners = ["fl", "fr", "rl", "rr"] as const;
type Wheels<T> = Record<TyreCorner, T>;
type Observation = {
  corner: TyreCorner;
  physicalId: string; // unique physical tyre, never a set counter
  confirmed: boolean;
  refreshed: boolean;
  refreshedAtMs: number; // original observation clock, not poll time
  refreshId: string; // wheel measurement revision, not the delivery id
  rest: number;
};
type Frame = {
  scope: string; // qualified session, physical car, driver, layout and continuous segment
  frameId: string;
  lap: number;
  measuredAtMs: number;
  continuous: boolean;
  service: "none" | "fuelOnly" | "replacement";
  wheels: Wheels<Observation>;
};
// Independently matched runs at the same stop. Track excludes the stop;
// service is measured total stationary time, not a sum of service components.
type MatchedRun = {
  scope: string; runId: string; green: boolean; comparable: boolean; confirmed: boolean;
  stopLap: number; nextLaps: number; fuelLitres: number; tyresChanged: boolean;
  trackSeconds: number; serviceSeconds: number;
};
export interface TyreStopInput {
  enabled?: boolean;
  scope: string;
  mounted: Wheels<string>;
  currentLap: number;
  nowMs: number;
  lapsToStop: number;
  threshold: number;
  frames: readonly Frame[];
  pair?: {
    keep: MatchedRun;
    change: MatchedRun;
    parallelRule?: { scope: string; confirmed: boolean };
  } | null;
}
const id = (v: string) => typeof v === "string" && v.trim().length > 0 && v === v.trim();
const lap = (v: number) => Number.isInteger(v) && v >= 0 && v < 32767;
const bounded = (n: number, max: number) => Number.isFinite(n) && n >= 0 && n <= max;

function economics(input: TyreStopInput) {
  const keep = input.pair?.keep;
  const change = input.pair?.change;
  if (!keep || !change || keep.tyresChanged !== false || change.tyresChanged !== true ||
      keep.runId === change.runId || keep.nextLaps !== change.nextLaps || keep.fuelLitres !== change.fuelLitres) return null;
  // Only compare like-for-like green runs close to the observed replay pace.
  const first = input.frames[0];
  const last = input.frames[input.frames.length - 1];
  const lapSeconds = (last.measuredAtMs - first.measuredAtMs) / 1000 / (last.lap - first.lap);
  for (const run of [keep, change]) {
    if (!id(run.runId) || run.scope !== input.scope || run.green !== true || run.comparable !== true || run.confirmed !== true ||
        run.stopLap !== input.currentLap + input.lapsToStop || !lap(run.nextLaps) || run.nextLaps === 0 ||
        !bounded(run.fuelLitres, 1000) || !bounded(run.serviceSeconds, 900) ||
        !bounded(run.trackSeconds, 604799) || Math.abs(run.trackSeconds / run.nextLaps - lapSeconds) > lapSeconds * 0.1) return null;
  }
  const trackDelta = keep.trackSeconds - change.trackSeconds;
  const extraService = change.serviceSeconds - keep.serviceSeconds;
  // A shorter observed stop is not a benefit attributable to changing tyres.
  const rule = input.pair?.parallelRule;
  if (change.serviceSeconds <= 0 || (keep.fuelLitres > 0 && keep.serviceSeconds <= 0) || extraService < 0 ||
      (extraService === 0 && (rule?.confirmed !== true || rule.scope !== input.scope))) return null;
  return { trackDelta, extraService, netSeconds: trackDelta - extraService };
}

function projectWheel(input: TyreStopInput, corner: TyreCorner) {
  const physicalId = input.mounted[corner];
  const revisions = new Set<string>();
  const rates: number[] = [];
  let previous: Frame | undefined;
  for (const frame of input.frames) {
    const wheel = frame.wheels?.[corner];
    if (!wheel || wheel.corner !== corner || wheel.physicalId !== physicalId || wheel.confirmed !== true ||
        wheel.refreshed !== true || wheel.refreshedAtMs !== frame.measuredAtMs ||
         !id(wheel.refreshId) || revisions.has(wheel.refreshId) || !bounded(wheel.rest, 100)) return null;
    revisions.add(wheel.refreshId);
    if (previous) {
      const rate = (previous.wheels[corner].rest - wheel.rest) / (frame.lap - previous.lap);
      if (!bounded(rate, 5)) return null;
      rates.push(rate);
    }
    previous = frame;
  }
  const rate = median(rates);
  if (!previous || rate == null || rate <= 0) return null;
  const current = previous.wheels[corner].rest;
  return { corner, current, rate, atStop: Math.max(0, current - rate * input.lapsToStop) };
}

/** Internal comparison only. No double-stint recommendation or advice mutation. */
export function compareTyreStop(input: TyreStopInput | null) {
  if (input?.enabled !== true || !id(input.scope) || !input.mounted ||
      !lap(input.currentLap) || !lap(input.lapsToStop) || !lap(input.currentLap + input.lapsToStop) ||
      !bounded(input.threshold, 100) || !Number.isSafeInteger(input.nowMs) ||
      !Array.isArray(input.frames) || input.frames.length < 4) return null;
  const tyres = corners.map(c => input.mounted[c]);
  if (!tyres.every(id) || new Set(tyres).size !== corners.length) return null;
  const ids = new Set<string>();
  let lastLap = -1, lastMs = -1;
  for (const frame of input.frames) {
    if (frame?.scope !== input.scope || !id(frame.frameId) || ids.has(frame.frameId) ||
        !lap(frame.lap) || frame.lap <= lastLap || !Number.isSafeInteger(frame.measuredAtMs) ||
        frame.measuredAtMs <= lastMs || frame.continuous !== true ||
        (frame.service !== "none" && frame.service !== "fuelOnly")) return null;
    ids.add(frame.frameId);
    lastLap = frame.lap;
    lastMs = frame.measuredAtMs;
  }
  if (lastLap !== input.currentLap || lastLap - input.frames[0].lap < 8 ||
      input.nowMs < lastMs || input.nowMs - lastMs > 120000) return null;
  const wheels = [];
  for (const corner of corners) {
    const wheel = projectWheel(input, corner);
    if (!wheel) return null;
    wheels.push(wheel);
  }
  const limiting = wheels.reduce((a, b) => a.atStop <= b.atStop ? a : b);
  return { wheels, limiting, belowThreshold: limiting.atStop < input.threshold, economics: economics(input) };
}