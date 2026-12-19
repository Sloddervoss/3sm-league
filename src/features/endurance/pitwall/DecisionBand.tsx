import { useContext } from "react";
import { Wrench } from "lucide-react";
import { LanguageContext } from "@/i18n/languageContextCore";
import type { Advice } from "./strategy/types";
import { formatLitres } from "./strategy/stopProjection";
import { TyreFuelCompare } from "./TyreFuelCompare";
import "./decisionCall.css";

const repairLabels = {
  mandatory: { nl: "reparatie verplicht", en: "Repairs required" },
  optional: { nl: "reparatie optioneel", en: "Repairs optional" },
};

interface DecisionBandProps {
  advice: Advice;
  live?: boolean;
  capturedAt?: string | null;
  currentDriver?: string | null;
  nextDriver?: string | null;
}

function callLabel(advice: Advice, en: boolean) {
  const laps = advice.lapsUntilPit;
  switch (advice.decision) {
    case "STAY_OUT": return en ? "STAY OUT" : "BLIJF BUITEN";
    case "PIT_THIS_LAP": return en ? "PIT THIS LAP" : "PIT DEZE RONDE";
    case "PIT_IN_LAPS":
      if (laps == null || !Number.isSafeInteger(laps) || laps <= 0) return null;
      return en ? `PIT IN ${laps} ${laps === 1 ? "LAP" : "LAPS"}`
        : `PIT OVER ${laps} ${laps === 1 ? "RONDE" : "RONDES"}`;
    default: return null;
  }
}

export function DecisionBand({ advice, live, capturedAt, currentDriver, nextDriver }: DecisionBandProps) {
  const en = useContext(LanguageContext)?.language === "en";
  if (live === false || advice.reasonCode === "stale_telemetry" || advice.finish?.finished ||
      advice.reasonCode === "finish_pending" || advice.reasonCode === "race_finished") return null;

  // Service is a live warning, never a new pit recommendation.
  const inBox = advice.inBox;
  if (inBox && inBox.repair !== "unknown") {
    const seconds = inBox.repairSeconds != null && Number.isFinite(inBox.repairSeconds) ? Math.round(inBox.repairSeconds) : null;
    const tone = inBox.repair === "mandatory" ? "border-orange-400/40 text-orange-300" : "border-sky-400/30 text-sky-200";
    return (
      <div className={`flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm ${tone}`}
        role="status" data-pitwall-in-box={inBox.repair}>
        <Wrench className="h-4 w-4" aria-hidden />
        <span>{en ? "Pit lane" : "pitstraat"}</span>
        <strong>{repairLabels[inBox.repair][en ? "en" : "nl"]}</strong>
        {seconds != null && <span className="tabular-nums" data-pitwall-repair-seconds={seconds}>{seconds} s</span>}
      </div>
    );
  }
  if (advice.reasonCode === "advice_disabled") {
    return <p role="status" className="text-sm text-amber-300">{en ? "Advice temporarily disabled" : "Advies tijdelijk uitgeschakeld"}</p>;
  }
  const action = callLabel(advice, en);
  if (!action || inBox || advice.confidence === "none") return null;
  // The live hook supplies validated connector/team/learned priors, not raw lap
  // arrays. Keep those engine calls provisional; never promote an unknown prior.
  const provisional = advice.confidence === "low";
  if (provisional && !(advice.fuel.source === "prior" &&
      ["connector", "team", "learned"].includes(advice.fuel.basis ?? "") &&
      advice.fuel.perLap != null && Number.isFinite(advice.fuel.perLap) && advice.fuel.perLap > 0)) return null;

  const pit = advice.decision !== "STAY_OUT";
  const projectie = pit ? advice.stopProjection : null;
  const add = advice.fuelToAddLitres;
  const showAdd = pit && add != null && Number.isFinite(add) && add > 0 &&
    (!projectie || (projectie.reasonCode === "ok" && projectie.fuelToAddLitres === add));
  const warning = projectie?.reasonCode === "box_unreachable" ? (en ? "Not enough fuel to reach the box" : "Te weinig brandstof tot de box")
    : projectie?.reasonCode === "no_arrival_margin" ? (en ? "No fuel margin" : "Geen brandstofmarge")
    : projectie?.reasonCode === "contradictory_distance" ? (en ? "Stop changed or missed" : "Stop gewijzigd of gemist") : null;
  const cause = !pit ? null : advice.reasonCode === "fuel_save_required" ? (en ? "Fuel saving" : "Brandstof sparen")
    : advice.binding === "tyres" ? (en ? "Tyres" : "Banden")
    : advice.binding === "both" ? (en ? "Fuel and tyres" : "Brandstof en banden")
    : !showAdd && advice.binding === "fuel" ? (en ? "Fuel" : "Brandstof") : null;
  const measurement = Date.parse(capturedAt ?? "");
  const stamp = Number.isFinite(measurement) ? new Date(measurement).toISOString().slice(11, 19) + " UTC" : null;
  const litres = (n: number, step?: number | null) => en ? formatLitres(n, step).replace(",", ".") : formatLitres(n, step);
  const context = (stamp || (live && currentDriver) || nextDriver) ? (
    <div className="pitwall-call-context mt-1 flex flex-wrap gap-x-3 text-sm text-slate-300">
      {stamp && <span>{(en ? "Sample" : "Meting")} {stamp}</span>}
      {live && currentDriver && <span>{en ? "Now" : "Nu"}: <b>{currentDriver}</b></span>}
      {nextDriver && <span>{en ? "Planned" : "Gepland"}: <b>{nextDriver}</b></span>}
    </div>
  ) : null;
  const compare = pit && advice.binding && advice.tyreFuel?.tyres.laps != null &&
    !advice.tyreEstimate?.experimenteel && advice.tyreFuel.fuel.laps != null;
  const arrival = projectie?.arrivalLitres;
  const hasArrival = arrival != null && Number.isFinite(arrival);

  return (
    <section className={`pitwall-call-layout rounded-lg border ${pit ? "border-orange-500/40 text-orange-300" : "border-emerald-500/25 text-emerald-300"}`}
      tabIndex={-1} data-pitwall-decision-band="true" data-pitwall-call={advice.decision}
      data-fuel-source={advice.fuel.basis} data-fuel-per-lap={advice.fuel.perLap ?? undefined}>
      <p className="font-bold tabular-nums" role="status" aria-live="polite" aria-atomic="true">
        <span>{action}</span>
        {cause && <span className="pitwall-call-reason"> · {cause}</span>}
        {showAdd && <span data-pitwall-call-fuel="true"> · {en ? "Add" : "Bijtanken"} <b>{litres(add, projectie?.fillStepLitres)} L</b></span>}
        {provisional && <span className="pitwall-call-reason"> · {en ? "Estimate" : "Schatting"}</span>}
      </p>
      {warning && <p className="text-sm text-amber-300" data-pitwall-stop-unknown>{warning}</p>}
      {(context || compare || hasArrival) && (
        <details className="text-sm text-slate-300">
          <summary className="cursor-pointer">Details</summary>
          {context}
          {projectie && hasArrival && (
            <div
              className="mt-2 space-y-0.5 font-mono text-[12px] tabular-nums text-gray-300"
              data-pitwall-stop-projection={projectie.reasonCode}
              data-pitwall-arrival={arrival}
              data-pitwall-room-now={projectie.roomNowLitres ?? "unknown"}
              data-pitwall-room-arrival={projectie.roomAtArrivalLitres ?? "unknown"}
              data-pitwall-stop-target={projectie.targetAfterServiceLitres ?? "unknown"}
              data-pitwall-stop-add={projectie.fuelToAddLitres ?? "unknown"}
              data-pitwall-stop-shortfall={projectie.uncoveredLitres ?? "unknown"}
              data-pitwall-finish-feasible={projectie.race?.finishFeasible ?? "unknown"}
              data-pitwall-stops-used={projectie.race?.stopsUsed ?? "unknown"}
            >
              <p data-pitwall-stop-arrival>
                {en ? "On arrival" : "verwacht bij aankomst"}{" "}
                <span className="font-bold text-gray-100">{litres(arrival, projectie.fillStepLitres)} L</span>
                {projectie.roomAtArrivalLitres != null && Number.isFinite(projectie.roomAtArrivalLitres) && (
                  <> · {en ? "room" : "ruimte"} {litres(projectie.roomAtArrivalLitres, projectie.fillStepLitres)} L</>
                )}
                {projectie.targetAfterServiceLitres != null && Number.isFinite(projectie.targetAfterServiceLitres) && (
                  <> · {en ? "after service" : "doel na service"} {litres(projectie.targetAfterServiceLitres, projectie.fillStepLitres)} L</>
                )}
              </p>
            </div>
          )}
          {compare && <TyreFuelCompare en={en} comparison={advice.tyreFuel} binding={advice.binding} laps={advice.lapsUntilPit} />}
        </details>
      )}
    </section>
  );
}
