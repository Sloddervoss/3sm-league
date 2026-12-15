import { gradeEn, lapsEn, projectionEn, reasonEn, tyreReasonEn } from "./decisionEnglish";
import { useContext, type ReactNode } from "react";
import "./decisionCall.css";
import { LanguageContext } from "@/i18n/languageContextCore";
import { withoutLiveTelemetry } from "./strategy/advise";
import { Disc3, Fuel, TriangleAlert, Wrench } from "lucide-react";
import type { Advice, RepairState } from "./strategy/types";
import { formatLitres } from "./strategy/stopProjection";
import type { TyreAdvice } from "./strategy/tyreWear";
import { TyreAdviceLine } from "./TyreAdviceLine";
import { TyreFuelCompare } from "./TyreFuelCompare";
import { gradeWord, stayOutLine } from "./tyreCopy";

/**
 * De beslissingsband.
 *
 * Eén regel die zegt wat je moet doen, waarom, en met hoeveel vertrouwen. Geen
 * tweede getal dat het eerste tegenspreekt: de band is de enige plek waar een
 * advies staat, de panelen eronder tonen de onderbouwing.
 *
 * Wat hier sinds S4 staat en wat er niet meer staat:
 *
 * - De bandenrij is een **graad**, geen getal: A toont een puntgetal, B een getal
 *   met marge, C een bereik en D één oorzaakregel. Die regel staat in
 *   `TyreAdviceLine`; dit component kiest hem niet.
 * - De vakjes `in de tank` en `banden` zijn weg. Daarvoor in de plaats staat
 *   `TyreFuelCompare`: twee grenzen in dezelfde eenheid, met dezelfde getallen
 *   als `lapsUntilPit`. Eén tank, één getal.
 * - `tanken` (liters) blijft: dat is de enige plek met liters bij de stop. Het
 *   label `zekerheid` heet nu `zekerheid tank`, want de banden hebben hun eigen
 *   graad en twee soorten zekerheid onder één kop is precies hoe dit paneel
 *   eerder ongeloofwaardig werd.
 * - In de pitbox komt er één strook bij: `reparatie verplicht / optioneel /
 *   onbekend`, met de tijd ernaast. Die hangt aan `advice.inBox` en verdwijnt
 *   zodra de auto weer buiten staat — het is een toestand van dit moment, geen
 *   geschiedenis. Geen paneel, geen tabel: dezelfde regelmaat als de bandenrij.
 */

const decisionLabel = (advice: Advice): string => {
  switch (advice.decision) {
    case "STAY_OUT":
      return "BLIJF BUITEN";
    case "PIT_THIS_LAP":
      return "PIT DEZE RONDE";
    case "PIT_IN_LAPS":
      return advice.lapsUntilPit == null
        ? "PIT"
        : `PIT OVER ${advice.lapsUntilPit} ${advice.lapsUntilPit === 1 ? "RONDE" : "RONDES"}`;
    default:
      return "GEEN ADVIES";
  }
};

const confidenceLabel: Record<Advice["confidence"], string> = {
  high: "betrouwbaar",
  medium: "redelijk",
  low: "voorlopig",
  none: "onvoldoende data",
};

/** Het label boven de bandenregel: wat je met de band moet doen. */
const tyreLabel: Record<TyreAdvice["action"], string> = {
  NO_CHANGE: "banden ok",
  CHANGE_AT_PLANNED_STOP: "wisselen bij stop",
  CHANGE_BEFORE_PLANNED_STOP: "wissel vóór stop",
  NO_ADVICE: "geen bandenadvies",
};

const tyreTone: Record<TyreAdvice["action"], string> = {
  NO_CHANGE: "border-emerald-400/30 bg-emerald-400/[0.08] text-emerald-300",
  CHANGE_AT_PLANNED_STOP: "border-sky-400/30 bg-sky-400/[0.08] text-sky-200",
  CHANGE_BEFORE_PLANNED_STOP: "border-orange-400/40 bg-orange-400/[0.10] text-orange-300",
  NO_ADVICE: "border-white/10 bg-white/[0.03] text-gray-400",
};

/**
 * De reparatiestrook: drie woorden, en ze zijn niet inwisselbaar. "verplicht"
 * betekent dat de auto er niet zonder wegkomt; "optioneel" dat het tijdwinst is;
 * "onbekend" dat de connector geen reparatietijd gaf. Zwijgen zou het derde
 * geval als het tweede laten lezen.
 */
const repairLabel: Record<RepairState, string> = {
  mandatory: "reparatie verplicht",
  optional: "reparatie optioneel",
  unknown: "reparatie onbekend",
};

const repairTone: Record<RepairState, string> = {
  mandatory: "border-orange-400/40 bg-orange-400/[0.10] text-orange-300",
  optional: "border-sky-400/30 bg-sky-400/[0.08] text-sky-200",
  unknown: "border-white/10 bg-white/[0.03] text-gray-400",
};

interface DecisionBandProps {
  advice: Advice;
  live?: boolean;
  capturedAt?: string | null;
  currentDriver?: string | null;
  nextDriver?: string | null;
}

export function DecisionBand({ advice: source, live, capturedAt, currentDriver, nextDriver }: DecisionBandProps) {
  const en = useContext(LanguageContext)?.language === "en";
  const advice = live === false || source.reasonCode === "stale_telemetry"
    ? withoutLiveTelemetry(source, source.reasonCode === "stale_telemetry" ? source.reason : undefined) : source;
  const stale = live === false || advice.reasonCode === "stale_telemetry";
  const building = !stale && live === true && advice.decision === "NO_ADVICE" && advice.reasonCode === "no_consumption";
  const pit = advice.decision === "PIT_IN_LAPS" || advice.decision === "PIT_THIS_LAP";
  const cause = !pit ? null : advice.reasonCode === "fuel_save_required" ? (en ? "Fuel saving" : "Brandstof sparen")
    : advice.binding === "tyres" ? (en ? "Tyres" : "Banden")
    : advice.binding === "both" ? (en ? "Fuel and tyres" : "Brandstof en banden")
    : advice.binding === "fuel" ? (en ? "Fuel" : "Brandstof") : null;
  const laps = advice.lapsUntilPit;
  const action = !en ? decisionLabel(advice) : advice.decision === "STAY_OUT" ? "STAY OUT"
    : advice.decision === "PIT_THIS_LAP" ? "PIT THIS LAP" : !pit ? "NO ADVICE"
    : laps == null ? "PIT" : `PIT IN ${laps} ${laps === 1 ? "LAP" : "LAPS"}`;
  const measurement = Date.parse(capturedAt ?? "");
  const stamp = Number.isFinite(measurement) ? new Date(measurement).toISOString().slice(11, 19) + " UTC" : null;
  const litres = (n: number, step?: number | null) => en ? formatLitres(n, step).replace(",", ".") : formatLitres(n, step);
  const context = (stamp || (live && !stale && currentDriver) || nextDriver) ? (
    <div className="pitwall-call-context mt-1 flex flex-wrap gap-x-3 text-sm text-slate-300">
      {stamp && <span>{stale ? (en ? "Last sample" : "Laatste meting") : (en ? "Sample" : "Meting")} {stamp}</span>}
      {live && !stale && currentDriver && <span>{en ? "Now" : "Nu"}: <b>{currentDriver}</b></span>}
      {nextDriver && <span>{en ? "Planned" : "Gepland"}: <b>{nextDriver}</b></span>}
    </div>
  ) : null;
  const rustig = advice.decision === "NO_ADVICE";
  const naarBinnen = pit;
  const banden = advice.tyres ?? null;
  const estimate = advice.tyreEstimate ?? null;
  // The pit deadline includes an extra lap of margin; it is not the range.
  // A descriptive wear percentage alone cannot prove both limits hold.
  const finishWear = !estimate?.experimenteel && estimate?.restPct != null &&
    advice.lapsToFinish != null && advice.tyreFuel?.tyres.laps != null &&
    advice.tyreFuel.tyres.laps >= advice.lapsToFinish ? estimate.restPct : null;
  // The repair strip is scoped to pit road, not proof of being in the stall.
  const inBox = advice.inBox ?? null;
  // De stopprojectie hoort bij de stop die dit advies noemt. Ze is null bij
  // "blijven buiten" en bij een leeg advies; nooit een half gevuld object.
  const projectie = pit ? advice.stopProjection ?? null : null;

  const rand = rustig
    ? "border-white/10 bg-white/[0.03]"
    : naarBinnen
      ? "border-orange-500/40 bg-orange-500/[0.10]"
      : "border-emerald-500/25 bg-emerald-500/[0.06]";

  const actieKleur = rustig
    ? "text-gray-300"
    : naarBinnen
      ? "text-orange-300"
      : "text-emerald-300";

  return (
    <section
      className={`pitwall-call-layout rounded-2xl border ${rand}`}
      tabIndex={-1}
      data-pitwall-decision-band="true"
      data-pitwall-call={advice.decision}
      data-fuel-source={advice.fuel?.basis}
      data-fuel-per-lap={advice.decision === "NO_ADVICE" ? undefined : advice.fuel?.perLap ?? undefined}
    >
      <div className="pitwall-decision-content min-w-0 flex-1">
        {/* Alleen de korte beslissing zit in de live region: één keer per ronde
            voorlezen, niet elke seconde. De onderbouwing staat eronder. */}
        <p
          className={`text-2xl font-black leading-tight tracking-tight ${actieKleur}`}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <span>{action}</span>{cause && <span className="pitwall-call-reason"> · {cause}</span>}
          {building && <span className="pitwall-call-reason"> · {en ? "Learning fuel use" : "Verbruik in opbouw"}</span>}
        </p>
        <p className="mt-1 max-w-2xl text-sm leading-5 text-gray-400">{live && stale
          ? (en ? "Telemetry only — sample time uncertain." : "Alleen telemetrie — meettijd onzeker.")
          : en ? reasonEn(advice) : advice.reason}</p>

        {/* De stopprojectie: alleen het volume voor de genoemde stop. De andere
            vier grootheden staan als data-attribuut klaar en niet als tweede
            opdracht in beeld; "ruimte nu" is geen tankadvies. */}
        {projectie && (
          <div
            className="mt-2 space-y-0.5 font-mono text-[12px] tabular-nums text-gray-300"
            data-pitwall-stop-projection={projectie.reasonCode}
            data-pitwall-arrival={projectie.arrivalLitres == null ? "unknown" : projectie.arrivalLitres}
            data-pitwall-room-now={projectie.roomNowLitres == null ? "unknown" : projectie.roomNowLitres}
            data-pitwall-room-arrival={
              projectie.roomAtArrivalLitres == null ? "unknown" : projectie.roomAtArrivalLitres
            }
            data-pitwall-stop-target={
              projectie.targetAfterServiceLitres == null ? "unknown" : projectie.targetAfterServiceLitres
            }
            data-pitwall-stop-add={
              projectie.fuelToAddLitres == null ? "unknown" : projectie.fuelToAddLitres
            }
            data-pitwall-stop-shortfall={
              projectie.uncoveredLitres == null ? "unknown" : projectie.uncoveredLitres
            }
            data-pitwall-finish-feasible={
              projectie.race?.finishFeasible == null
                ? "unknown"
                : String(projectie.race.finishFeasible)
            }
            data-pitwall-stops-used={
              projectie.race?.stopsUsed == null ? "unknown" : projectie.race.stopsUsed
            }
          >
            {projectie.arrivalLitres != null && (
              <p data-pitwall-stop-arrival>
                {en ? "On arrival" : "verwacht bij aankomst"}{" "}
                <span className="font-bold text-gray-100">
                  {litres(projectie.arrivalLitres, projectie.fillStepLitres)} L
                </span>
                {projectie.roomAtArrivalLitres != null && (
                  <> · {en ? "room" : "ruimte"} {litres(projectie.roomAtArrivalLitres, projectie.fillStepLitres)} L</>
                )}
                {projectie.targetAfterServiceLitres != null && (
                  <>
                    {" "}
                    · {en ? "after service" : "doel na service"}{" "}
                    {litres(projectie.targetAfterServiceLitres, projectie.fillStepLitres)} L
                  </>
                )}
              </p>
            )}
            {projectie.fuelToAddLitres == null && (
              <p className="text-amber-300/90" data-pitwall-stop-unknown>
                {en ? projectionEn[projectie.reasonCode] : projectie.reason}
              </p>
            )}
          </div>
        )}

        {/* Reparatiestrook: één regel over wat er in de box moet gebeuren. Geen
            paneel en geen tabel — dezelfde strook als de bandenrij eronder. */}
        {inBox && (
          <div
            className={`mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-2.5 py-1.5 ${repairTone[inBox.repair]}`}
            data-pitwall-in-box={inBox.repair}
          >
            <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider">
              <Wrench className="h-3 w-3" aria-hidden />
              {en ? "Pit lane" : "pitstraat"}
            </span>
            <span className="text-[12px] font-bold">{en ? ({ mandatory: "Repairs required", optional: "Repairs optional", unknown: "Repair status unknown" })[inBox.repair] : repairLabel[inBox.repair]}</span>
            <span
              className="ml-auto font-mono text-[12px] tabular-nums"
              data-pitwall-repair-seconds={inBox.repairSeconds == null ? "unknown" : Math.round(inBox.repairSeconds)}
              aria-label={
                inBox.repairSeconds == null
                  ? (en ? "Repair time unknown" : "reparatietijd onbekend")
                  : en ? `Repair time ${Math.round(inBox.repairSeconds)} seconds` : `reparatietijd ${Math.round(inBox.repairSeconds)} seconden`
              }
            >
              {inBox.repairSeconds == null ? "—" : `${Math.round(inBox.repairSeconds)} s`}
            </span>
          </div>
        )}

        {banden && (
          <div className="mt-2 space-y-1.5" data-pitwall-tyre-action={banden.action}>
            <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm leading-5">
              <span
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${tyreTone[banden.action]}`}
              >
                <Disc3 className="h-3 w-3" />
                {en ? ({ NO_CHANGE: "Tyres OK", CHANGE_AT_PLANNED_STOP: "Change at stop", CHANGE_BEFORE_PLANNED_STOP: "Change before stop", NO_ADVICE: "No tyre advice" })[banden.action] : tyreLabel[banden.action]}
              </span>
              {estimate ? (
                <span
                  className="text-[10px] font-bold uppercase tracking-wider text-gray-500"
                  data-pitwall-tyre-grade-label={estimate.grade}
                >
                  {estimate.grade} · {en ? gradeEn[estimate.grade] : gradeWord(estimate.grade)}
                </span>
              ) : (
                <span className={banden.action === "NO_ADVICE" ? "text-gray-500" : "text-gray-300"}>
                  {en ? tyreReasonEn(banden) : banden.reason}
                </span>
              )}
            </p>
            {estimate && <TyreAdviceLine en={en} estimate={estimate} />}
          </div>
        )}

        {advice.decision === "STAY_OUT" && (
          <p className="mt-3 font-mono text-[12px] tabular-nums text-gray-300" data-pitwall-stay-out>
            {en ? [
              finishWear != null && `Tyres ${Math.floor(finishWear)}%`,
              advice.lapsOnFuel != null && `Fuel ${lapsEn(advice.lapsOnFuel)}`,
              advice.lapsToFinish == null ? "No stop needed" : `${lapsEn(advice.lapsToFinish)} to finish`,
            ].filter(Boolean).join(" · ") : stayOutLine({
              restPct: finishWear,
              fuelLaps: advice.lapsOnFuel,
              lapsToFinish: advice.lapsToFinish,
            })}
          </p>
        )}

        <div className="pitwall-decision-compare mt-3">
          <TyreFuelCompare
            en={en}
            comparison={advice.tyreFuel ?? null}
            binding={advice.binding ?? null}
            laps={advice.lapsUntilPit}
          />
        </div>
      </div>

      {rustig ? context : (
        <div className="pitwall-call-stats shrink-0" data-pitwall-call-fuel="true">
          <div className="flex items-stretch gap-2">
            <Stat
              icon={<Fuel className="h-4 w-4" />}
              label={en ? "Fuel to add" : "bijtanken"}
              waarde={
                advice.fuelToAddLitres == null
                  ? "—"
                  : `${litres(advice.fuelToAddLitres, projectie?.fillStepLitres)} L`
              }
              onbekend={advice.fuelToAddLitres == null}
            />
            <div className="flex min-w-[104px] flex-col justify-center rounded-xl border border-white/5 bg-black/20 px-3 py-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500">{en ? "Fuel confidence" : "zekerheid tank"}</span>
              <span className="mt-0.5 flex items-center gap-1.5 text-sm font-bold text-gray-200">
                {advice.confidence === "none" && <TriangleAlert className="h-3.5 w-3.5 text-amber-300" />}
                {en ? ({ high: "high", medium: "medium", low: "provisional", none: "insufficient" })[advice.confidence] : confidenceLabel[advice.confidence]}
              </span>
            </div>
          </div>
          {context}
        </div>
      )}
    </section>
  );
}

function Stat({
  icon,
  label,
  waarde,
  onbekend,
}: {
  icon: ReactNode;
  label: string;
  waarde: string;
  onbekend: boolean;
}) {
  return (
    <div className="flex min-w-[104px] flex-col justify-center rounded-xl border border-white/5 bg-black/20 px-3 py-2">
      <span className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-gray-500">
        <span className="text-gray-400">{icon}</span>
        {label}
      </span>
      <span className={`mt-0.5 text-sm font-bold ${onbekend ? "text-gray-500" : "text-white"}`}>{waarde}</span>
    </div>
  );
}
