import { useContext } from "react";
import { LanguageContext } from "@/i18n/languageContextCore";
import { estimateFuelPerLap } from "./strategy/fuelModel";
import { Fuel } from "lucide-react";
import type { Advice, PitWindow } from "./strategy/types";
import { finiteNonNegative } from "./elementPresentation";
import type { PitwallPlannedStint } from "./pitwallHelpers";
import type { PitwallStrategyRow } from "./pitwallHelpers";
import { formatFuel, strategyStatusInfo } from "./pitwallHelpers";
import { fuelScenarios } from "./strategy/fuelScenarios";
import { fuelVariants, usableFuelSamples, type FuelSample } from "./strategy/fuelVariants";
import { PitwallPanel } from "./PitwallPanel";

interface Props {
  advice?: Advice;
  currentLitres?: number | null;
  window?: PitWindow | null;
  plannedStints?: PitwallPlannedStint[];
  strategy: PitwallStrategyRow | null;
  /** Laatste geldige verbruiksmetingen (nieuwste eerst), uit de pitwall-RPC. */
  fuelSamples?: ReadonlyArray<FuelSample> | null;
  /** Tankinhoud uit de sessiegegevens; null als SimHub die niet levert. */
  tankCapacityLitres?: number | null;
}

/**
 * Brandstof & stint.
 *
 * Grote huidige waarde, daaronder de bestaande range, het verbruik, de
 * finishbehoefte en de meetbasis. Het bestaande adviesvenster wordt alleen
 * weergegeven, niet opnieuw berekend. De lijst komt uit de echte planning.
 *
 * Op alle dashboards is het motoradvies leidend, ook als daar een getal ontbreekt.
 */
export const FuelPanel = ({ strategy, advice, currentLitres, window, plannedStints = [], fuelSamples = [], tankCapacityLitres = null }: Props) => {
  const english = useContext(LanguageContext)?.language === "en";
  const title = english ? "Fuel & stint" : "Brandstof & stint";
  if (!strategy || advice?.reasonCode === "stale_telemetry") {
    return (
      <PitwallPanel title={title} slot="fuel">
        <p className="text-[12px] text-slate-500">—</p>
      </PitwallPanel>
    );
  }

  // A missing model value is not permission to fall back to another calculation.
  const samples = advice ? advice.fuel.samples : strategy.valid_fuel_sample_count;
  const isLowSample = advice ? advice.confidence === "low" : strategy.strategy_status === "low_sample" || samples < 5;
  const isInsufficient = advice ? advice.decision === "NO_ADVICE" : strategy.strategy_status === "insufficient_data";
  const reading = advice?.fuel.tankLitres !== undefined ? advice.fuel.tankLitres
    : currentLitres !== undefined ? currentLitres : strategy.current_fuel_litres;
  const fuel = finiteNonNegative(reading) ? reading : null;
  const laps = advice ? isInsufficient ? null : advice.lapsOnFuel : strategy.fuel_laps_remaining;
  const perLap = advice ? isInsufficient ? null : advice.fuel.perLap : strategy.fuel_per_lap_litres;
  const average = strategy.race_fuel_per_lap_litres;
  const raceAvg = finiteNonNegative(average) && average >= .2 && average <= 15 ? average : null;
  // Never mix a fractional clock estimate with the band’s full-lap horizon.
  const toFinish = advice ? (isInsufficient ? null : advice.fuelToFinish?.litres ?? null)
    : strategy.fuel_to_finish_litres;
  const sufficient = advice ? null : strategy.fuel_sufficient_to_finish;
  const pitLap = advice ? advice.lapsCompleted ?? null : strategy.last_completed_laps;
  const pitWindow = advice ? advice.window : window;
  const validWindow = pitWindow && finiteNonNegative(pitWindow.earliestLap) && finiteNonNegative(pitWindow.latestLap) && pitWindow.latestLap >= pitWindow.earliestLap ? pitWindow : null;
  const windowPosition = validWindow && finiteNonNegative(pitLap) ? Math.max(0, Math.min(100, (pitLap - validWindow.earliestLap) / Math.max(1, validWindow.latestLap - validWindow.earliestLap) * 100)) : null;
  const consumptionDelta = finiteNonNegative(perLap) && perLap > 0 && finiteNonNegative(raceAvg) && raceAvg > 0 ? perLap - raceAvg : null;
  const status = advice?.reasonCode === "pit_lane" && fuel == null ? (english ? "Pit lane" : "Pitstraat")
    : advice?.reasonCode === "finish_pending" ? (english ? "Own finish not yet confirmed" : "Eigen finish nog niet bevestigd")
    : advice?.reasonCode === "race_finished" ? (english ? "Finished" : "Finish bereikt")
    : !advice ? strategyStatusInfo(strategy.strategy_status).label
    : !isInsufficient && isLowSample ? (english ? "Provisional" : "Voorlopig") : null;
  // De finishbehoefte is in liters bekend; het aantal rondes volgt daaruit, zodat
  // de scenario's met dezelfde invoer rekenen als de rest van het paneel.
  const lapsToFinish = advice ? (isInsufficient ? null : advice.lapsToFinish) : toFinish != null && perLap != null && perLap > 0 ? toFinish / perLap : null;
  const scenarios = fuelScenarios({ reserveLaps: advice?.fuel.reserveLaps, fuelLitres: fuel, perLap, lapsRemaining: lapsToFinish, tankCapacityLitres }, english);
  // Vier schattingen naast elkaar. EST komt uit de rekenkern, de rest uit de
  // gemeten reeks; zonder monsters blijven die leeg in plaats van verzonnen.
  const variants = fuelVariants({ samples: fuelSamples, estPerLap: perLap, fuelLitres: fuel, lapsToFinish, tankCapacityLitres });
  const comparisons = usableFuelSamples(fuelSamples);
  const teamEstimate = estimateFuelPerLap(comparisons.map(row => row.used));
  const history = comparisons.slice(0, 3);

  const tankLabel = advice?.reasonCode === "pit_lane" && fuel != null ? (english ? "Pit lane fuel level" : "Tankstand tijdens de stop")
    : advice?.reasonCode === "no_consumption" && fuel != null ? (english ? "Tank level only" : "Alleen tankinhoud")
    : english ? "In tank" : "In de tank";

  return (
    <PitwallPanel
      title={title}
      slot="fuel"
      meta={status && <span className={isLowSample ? "text-amber-300" : undefined}>{status}</span>}
    >
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="text-[12px] font-semibold uppercase tracking-[0.12em] text-slate-500"><Fuel className="mr-1 inline h-3 w-3" aria-hidden />{tankLabel}</p>
          <p className="mt-1 font-mono text-[32px] font-bold leading-none tabular-nums text-white" data-pitwall-fuel-value="true">
            {fuel != null ? formatFuel(fuel) : "—"}
            {fuel != null && finiteNonNegative(tankCapacityLitres) && tankCapacityLitres > 0 && tankCapacityLitres >= fuel && (
              <span className="ml-1 text-[13px] font-normal text-slate-500">{english ? "of" : "van"} {formatFuel(tankCapacityLitres)}</span>
            )}
          </p>
        </div>
        {laps != null && (
          <div className="text-right">
            <p className="text-[12px] font-semibold uppercase tracking-[0.12em] text-slate-500">{advice ? "Bereik met reserve" : "Nog"}</p>
            <p className="mt-1 font-mono text-[22px] font-bold leading-none tabular-nums text-emerald-300">{laps.toFixed(1)}</p>
            <p className="mt-1 text-[11px] text-slate-500">ronden</p>
          </div>
        )}
      </div>

      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 border-t border-[#161C27] pt-2 text-[12px] leading-4">
        {perLap != null && <Row label="Verbruik" value={`${perLap.toFixed(3)} L/ronde`} />}
        {raceAvg != null && <Row label="Race gem." value={`${raceAvg.toFixed(3)} L/ronde`} />}
        {toFinish != null && <Row label={advice ? "Tot finish excl. reserve" : "Tot finish"} value={formatFuel(toFinish)} />}
        {sufficient != null && (
          <Row
            label="Voldoende (zonder reserve)"
            value={sufficient ? "Ja" : "Nee"}
            tone={sufficient ? "text-emerald-300" : "text-red-300"}
          />
        )}
        {scenarios.targetPerLap != null && (
          <Row label="Doel" value={`${scenarios.targetPerLap.toFixed(3)} L/ronde`} />
        )}
        {scenarios.extraLaps != null && (
          <Row
            label="Extra afstand"
            value={scenarios.extraLaps > 0 ? `${scenarios.extraLaps} ronde${scenarios.extraLaps === 1 ? "" : "s"}` : "geen"}
            tone={scenarios.extraLaps > 0 ? "text-emerald-300" : "text-slate-300"}
          />
        )}
      </dl>

      {variants.some((variant) => variant.perLap != null) && (
        <div className="mt-2 border-t border-[#161C27] pt-2 text-[11px] leading-4" data-pitwall-fuel-variants="true">
          <div className="grid grid-cols-[3.6rem_repeat(4,minmax(0,1fr))] gap-x-2">
            <span />
            {variants.map((variant) => (
              <span key={variant.key} className={`text-right font-semibold ${variant.key === "est" ? "text-orange-300" : "text-slate-400"}`}>
                {variant.label}
              </span>
            ))}
            <span className="text-slate-500">L/ronde</span>
            {variants.map((variant) => (
              <span key={variant.key} className="text-right font-mono tabular-nums text-slate-200">
                {variant.key === "est" && perLap != null ? perLap.toFixed(3) : variant.perLap != null ? variant.perLap.toFixed(3) : "—"}
              </span>
            ))}
            <span className="text-slate-500">Zonder reserve (r)</span>
            {variants.map((variant) => (
              <span key={variant.key} className="text-right font-mono tabular-nums text-slate-200">
                {variant.lapsLeft != null ? variant.lapsLeft : "—"}
              </span>
            ))}
          </div>
        </div>
      )}

      {history.length > 0 && (
        <p className="mt-1 text-[11px] text-slate-500" data-pitwall-fuel-history="true">
          Teamhistorie · alleen vergelijking: {teamEstimate.perLap != null && teamEstimate.sigma != null &&
            `${teamEstimate.samples} rondes · ${teamEstimate.perLap.toFixed(3)} L/ronde · spreiding ${teamEstimate.sigma.toFixed(3)} L/ronde · `}
          {history.map((sample) => `R${sample.lap} ${sample.used.toFixed(2)} L`).join(" · ")}
        </p>
      )}

      {scenarios.verdict !== "onbekend" && (
        <p
          className={`mt-1 text-[11px] ${
            scenarios.verdict === "tekort" ? "text-red-300" : scenarios.verdict === "extra_ronde" ? "text-emerald-300" : "text-slate-400"
          }`}
          data-pitwall-fuel-scenarios="true"
        >
          {english ? `With a ${scenarios.reserveLaps}-lap reserve:` : `Met ${scenarios.reserveLaps} ronde reserve:`} {scenarios.reason}
        </p>
      )}

      {consumptionDelta != null && <p className={`mt-1 text-[11px] ${consumptionDelta < 0 ? "text-emerald-300" : "text-orange-300"}`}>Δ vs racegem. {consumptionDelta >= 0 ? '+' : ''}{consumptionDelta.toFixed(3)} L/r</p>}
      {validWindow && <div className="mt-2 text-[12px]" data-pitwall-window="true">
        <p className="flex justify-between text-slate-400"><span>Pitwindow{pitLap != null ? ` · nu R${pitLap}` : ""}</span><span className="font-mono text-emerald-300">R{validWindow.earliestLap}–{validWindow.latestLap}</span></p>
        <div className="relative mt-1 h-2 rounded bg-emerald-400/20" role="img" aria-label={`Pitwindow ronde ${validWindow.earliestLap} tot ${validWindow.latestLap}${windowPosition != null ? `, huidige ronde ${pitLap}` : ''}`}>
          {windowPosition != null && <span className="absolute -top-0.5 h-3 w-1 bg-orange-400" style={{ left: `calc(${windowPosition}% - 2px)` }} />}
        </div>

      </div>}
      {plannedStints.length > 0 && <div className="mt-1 text-[12px]" data-pitwall-stint-plan="true">
        <p className="font-bold text-slate-300">Stintplanning</p>
        <ol className="max-h-[51px] overflow-auto overscroll-contain" tabIndex={0} aria-label="Volledige stintplanning" style={{ lineHeight: "16px" }}>
          {plannedStints.map((stint, i) => <li key={stint.id} className="flex justify-between gap-2 border-t border-white/5"><span>{i + 1}. {stint.driver_id}{stint.status === 'in_car' ? ' (huidig)' : ' (gepland)'}</span><span className="whitespace-nowrap font-mono">{stint.expected_laps} r</span></li>)}
        </ol>
      </div>}
      {(!isInsufficient || (!advice && fuel != null)) && <p className={`mt-1 text-[11px] ${isLowSample ? "text-amber-300/90" : "text-slate-500"}`} data-pitwall-fuel-basis="true">
        {isInsufficient ? "Alleen tankinhoud; verbruik en bereik vereisen een gebonden race."
          : advice?.fuel.basis === "learned" ? `Persoonlijke bovengrens · ${advice.fuel.modelVersion ?? "voorzichtigere schatting"} · ${samples} eigen rondes${advice.fuel.sigma == null ? " · spreiding onbekend" : ""}`
          : advice?.fuel.source === "prior" ? `Voorlopige schatting · ${advice.fuel.basis === "connector" ? "connector" : advice.fuel.basis === "team" ? "teamverbruik" : "startwaarde"} · geen eigen meetreeks · 0 eigen rondes · spreiding onbekend`
          : `Meetbasis: ${samples} geldige samples${isLowSample ? " — weinig data" : ""}`}
        {!isInsufficient && advice?.fuel.source === "measured" && advice.fuel.sigma != null && ` · spreiding ${advice.fuel.sigma.toFixed(3)} L/ronde`}
      </p>}
    </PitwallPanel>
  );
};

function Row({ label, value, tone = "text-slate-200" }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <dt className="text-slate-500">{label}</dt>
      <dd className={`font-mono font-semibold tabular-nums ${tone}`}>{value}</dd>
    </div>
  );
}