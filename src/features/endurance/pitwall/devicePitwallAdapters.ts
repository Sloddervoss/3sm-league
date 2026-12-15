import { representativeLapTimes } from "./strategy/fuelToFinish";
/* Device-scope Pitwall adapters — DEV/staff "Pitwall Test" page.
 *
 * Maps a SimHub device's scoped telemetry (simhub_telemetry_latest.v3_normalized,
 * read via get_simhub_device_details) into the fields the shared Pitwall panels
 * accept. Unlike the team Pitwall read path (get_pitwall_data), there is NO
 * strategy / raceRun context here, so anything consumption/strategy-derived is
 * deliberately null (no fabricated pit-in, fuel-per-lap or fuel-to-add).
 */
import type {
  V3Normalized,
  PitwallPositionData,
  PitwallPaceData,
  PitwallRaceClock,
  PitwallStrategyRow,
} from "./pitwallHelpers";

/** Telemetry newer than this (ms) counts as LIVE. */
export const LIVE_WINDOW_MS = 10_000;

export function isTelemetryLive(telemetryReceivedAt?: string | null): boolean {
  if (!telemetryReceivedAt) return false;
  const t = Date.parse(telemetryReceivedAt);
  if (Number.isNaN(t)) return false;
  return Date.now() - t <= LIVE_WINDOW_MS;
}

export function devicePosition(v3?: V3Normalized | null): PitwallPositionData | null {
  const p = v3?.position;
  if (!p) return null;
  if (p.position == null && p.classPosition == null && p.gapToLeaderSeconds == null) return null;
  return {
    overallPosition: p.position ?? null,
    classPosition: p.classPosition ?? null,
    gapToLeaderSeconds: p.gapToLeaderSeconds ?? null,
  };
}

export function devicePace(v3?: V3Normalized | null): PitwallPaceData | null {
  const t = v3?.timing;
  if (!t) return null;
  if (t.lastLapTimeSeconds == null && t.bestLapTimeSeconds == null) return null;
  return {
    lastLapSeconds: t.lastLapTimeSeconds ?? null,
    bestLapSeconds: t.bestLapTimeSeconds ?? null,
    stintAvgSeconds: null, // requires per-stint calc; not present at device scope
    targetSeconds: null,   // requires pace targets from the planner
  };
}

export function deviceRaceClock(v3?: V3Normalized | null): PitwallRaceClock | null {
  const s = v3?.session;
  if (!s) return null;
  if (s.sessionTimeRemainingSeconds == null && s.sessionLapsRemaining == null) return null;
  return {
    remainingSeconds: s.sessionTimeRemainingSeconds ?? null,
    remainingLaps: s.sessionLapsRemaining ?? null,
  };
}

/** Honest strategy-shaped row for the shared panels. All consumption-based
 *  fields stay null: device-scope telemetry has no fuel-per-lap/raceRun to
 *  compute pit-in or fuel-to-add from. Panels render those as "—".
 */
export function deviceStrategyRow(v3?: V3Normalized | null): PitwallStrategyRow {
  return {
    race_run_id: "",
    event_id: "",
    team_id: "",
    fuel_per_lap_litres: null,
    race_fuel_per_lap_litres: null,
    fuel_laps_remaining: null,
    valid_fuel_sample_count: 0,
    current_stint_valid_sample_count: 0,
    current_fuel_stint: 0,
    last_completed_laps: v3?.timing?.completedLaps ?? null,
    current_fuel_litres: v3?.fuel?.fuelLitres ?? null,
    session_laps_remaining: v3?.session?.sessionLapsRemaining ?? null,
    fuel_to_finish_litres: null,
    fuel_sufficient_to_finish: null,
    strategy_status: "insufficient_data",
    strategy_reason: "Device-scope: geen gebonden raceRun voor strategieberekening",
    updated_at: new Date().toISOString(),
    fuel_to_add_litres: null,
  };
}

/** Auto track detection: prefer V3 identity (iRacing sends track+config);
 *  falls back to the latest telemetry's legacy track_name.
 */
export function deviceTrackLabel(
  v3?: V3Normalized | null,
  legacyTrackName?: string | null,
): string {
  const name = v3?.identity?.trackName || legacyTrackName || "";
  const config = v3?.identity?.trackConfig ?? "";
  return [name, config].filter(Boolean).join(" - ") || "";
}
/** Timing only: never copy sandbox data to a different device/session or to the fuel series. */
export function deviceLapTimes(data: {
  device?: { id?: string };
  v3_normalized?: { transportSessionId?: string | null };
  lap_samples?: { lap: number; seconds: number | null; driver: string | null }[];
} | null | undefined, deviceId: string | null | undefined, live: V3Normalized | null): number[] {
  const session = live?.transportSessionId;
  const completed = live?.timing?.completedLaps;
  if (!deviceId || data?.device?.id !== deviceId || !session || session === "onbekend" ||
      data.v3_normalized?.transportSessionId !== session || !Array.isArray(data.lap_samples) ||
      completed == null || !Number.isSafeInteger(completed)) return [];
  const laps = new Map<number, number | null>();
  for (const row of data.lap_samples) {
    if (!row || !Number.isSafeInteger(row.lap) || row.lap < 1 || row.lap > completed) continue;
    const prior = laps.get(row.lap);
    const seconds = row.seconds;
    const valid = typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 20 && seconds <= 600;
    laps.set(row.lap, valid && (prior === undefined || prior === seconds) ? seconds : null);
  }
  const values = [...laps].sort(([a],[b]) => b-a).slice(0,20).flatMap(([,s]) => s == null ? [] : [s]);
  return representativeLapTimes(values, live?.timing?.bestLapTimeSeconds);
}
/** An unavailable optional RPC says nothing about the live lap. A matching
 * series that failed the pace checks must not be re-used via its last value. */
export function deviceReference(...args: Parameters<typeof deviceLapTimes>) {
  const [data, deviceId, live] = args;
  const lapTimeSamples = deviceLapTimes(...args);
  const session = live?.transportSessionId;
  const excludeLastLap = Boolean(lapTimeSamples.length === 0 && deviceId && data?.device?.id === deviceId &&
    session && session !== "onbekend" && data.v3_normalized?.transportSessionId === session &&
    Array.isArray(data.lap_samples) && data.lap_samples.length > 0);
  return { lapTimeSamples, excludeLastLap };
}
