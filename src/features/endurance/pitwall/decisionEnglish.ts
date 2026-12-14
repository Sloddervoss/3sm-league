import type { Advice, StopProjectionReason } from "./strategy/types";
import type { TyreAdvice } from "./strategy/tyreWear";
import type { TyreEstimate } from "./strategy/tyreGrade";

export const lapsEn = (n: number) => `${n} ${n === 1 ? "lap" : "laps"}`;
export const gradeEn = { A: "strong", B: "moderate", C: "weak", D: "plan" };
export const projectionEn: Record<StopProjectionReason, string> = {
  ok: "Fuel to add unavailable.",
  unknown_fuel: "No fuel level reported.",
  unknown_consumption: "No reliable fuel consumption per lap.",
  unknown_distance: "Distance to the pit box is unconfirmed.",
  unknown_target: "Distance after the stop is unconfirmed.",
  unknown_limit: "Session fuel limit unavailable.",
  unknown_fill_step: "Fuel increment is unconfirmed.",
  box_unreachable: "Not enough fuel to reach the pit box.",
  no_arrival_margin: "No fuel margin on arrival at the pit box.",
  contradictory_distance: "Conflicting stop distance. Check the planned stop.",
};

export function tyreCauseEn(e: TyreEstimate) {
  const since = e.causeLap == null ? "" : ` since lap ${e.causeLap}`;
  switch (e.cause) {
    case "stalled_values": case "stale_wear": return `Reading unchanged${since}`;
    case "jump": return "Reading jumped in one lap";
    case "tyre_change": return `Tyres changed${e.causeLap == null ? "" : ` on lap ${e.causeLap}`}${e.causeLaps == null ? "" : ` · ${lapsEn(e.causeLaps)} on this set`}`;
    case "too_few_samples": return e.causeLaps == null ? "Too few samples on this set" : `${lapsEn(e.causeLaps)} on this set`;
    case "not_wearing": return "No measurable wear";
    case "implausible": return "Implausible wear per lap";
    case "unknown_horizon": return "Next stop unknown";
    case "stale_telemetry": return e.causeLaps == null ? "Reading too old" : `Reading ${e.causeLaps} s old`;
    case "no_baseline": return "Distance to finish unknown";
    case "no_anchor": return "No reference since last stop";
    case "wet": return "Wet track — dry model unavailable";
    case "series_break": return "Gap in tyre readings";
    case "in_pit_stall": return "In pit lane — no estimate";
    case "too_few_laps": return e.causeLaps == null ? "Too few laps since stop" : `${lapsEn(e.causeLaps)} since stop`;
    default: return "No tyre reading since last stop";
  }
}

export function tyreReasonEn(t: TyreAdvice) {
  if (t.action !== "NO_ADVICE" && t.lapsRemaining != null) {
    const wear = t.wearPerLap == null ? "" : ` · ${t.wearPerLap.toFixed(2)} pp/lap`;
    const target = t.mustSurviveLaps == null ? "" : ` · ${lapsEn(t.mustSurviveLaps)} to ${t.horizon === "finish" ? "finish" : "planned stop"}`;
    return `${lapsEn(t.lapsRemaining)} of tyre life${wear} ${t.weakestCorner?.toUpperCase() ?? ""}${target}`;
  }
  switch (t.reasonCode) {
    case "too_few_samples": return "Not enough laps with tyre readings.";
    case "tyre_change": return "Not enough laps since the tyre change.";
    case "stalled_values": return "Intermittent readings prevent a reliable wear rate.";
    case "jump": return "Wear reading jumped by over two points in one lap.";
    case "not_wearing": return "No recent measurable wear.";
    case "implausible": return "Implausible wear per lap.";
    case "unknown_horizon": case "no_baseline": return "Required tyre life unknown.";
    case "race_finished": return "Race finished.";
    case "stale_telemetry": return "No current telemetry.";
    default: return "Tyre wear unavailable.";
  }
}

export function reasonEn(a: Advice) {
  switch (a.reasonCode) {
    case "advice_disabled": return "Advice temporarily disabled.";
    case "pre_race": return "Race not yet active.";
    case "finish_pending": return "Checkered flag. Your finish is not yet confirmed.";
    case "pit_lane": return "In pit lane. Advice resumes on exit.";
    case "fuel_based": case "in_window": return "Fuel limits this stint.";
    case "no_consumption": return "Not enough reliable laps yet.";
    case "stale_telemetry": return "No current telemetry.";
    case "race_finished": return "Race finished.";
    case "no_fuel_reading": return "No fuel level reported.";
    case "no_range": return "Fuel range unknown.";
    case "unconfirmed_pace": return "No confirmed lap time to verify fuel to finish.";
    case "fuel_to_finish": return `Enough fuel to finish${a.lapsToFinish == null ? "" : ` · ${lapsEn(a.lapsToFinish)} left`}${a.lapsOnFuel == null ? "" : ` · ${lapsEn(a.lapsOnFuel)} of fuel`}.`;
    case "fuel_critical": return `Cannot delay the stop${a.lapsOnFuel == null ? "" : ` · ${lapsEn(a.lapsOnFuel)} of fuel`}.`;
    case "fuel_save_required": return a.window ? `Save ${lapsEn(a.window.lapsToSave)} of fuel for a ${a.window.stopsRequired}-stop strategy or add a stop.` : "Fuel saving required.";
    case "tyre_life": return a.binding === "both" ? "Fuel and tyres reach their limits together." : a.tyres ? tyreReasonEn(a.tyres) : "Tyres limit this stint.";
    default: return a.reason;
  }
}
