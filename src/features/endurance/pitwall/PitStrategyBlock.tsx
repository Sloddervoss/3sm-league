import type { PitwallStrategyRow } from "./pitwallHelpers";
import type { PitStopMeasurement } from "./strategy/types";
import { pickPitLossDisplay, type LearnedPitLoss } from "./strategy/learnedPitLoss";
import { PitPoolingToggle } from "./PitPoolingToggle";
import { PitSectorClockLine } from "./PitSectorClockLine";

interface Props {
  strategy: PitwallStrategyRow | null;
  driverName: string | null;
  nextDriverName?: string | null;
  /** Punt 9: gemeten pitlanetijd; null zolang er geen stop gemeten is. */
  pitLoss?: PitStopMeasurement | null;
  /** Geleerd netto verlies (pitstraat min stretch); null zonder genoeg eigen stops. */
  learnedLoss?: LearnedPitLoss | null;
  /** Live sectorklok (afgeleid uit baanpositie); null zonder meting. */
  sectorClock?: unknown;
}

/**
 * De pitactie van deze stint.
 *
 * Dit blok telt niets meer af en noemt geen tweede brandstofgetal. `PIT IN n`,
 * `fuelLaps.toFixed(1) ronden` en `formatLaps(fuelLaps) over` waren drie
 * formuleringen van dezelfde tank, uit een andere formule dan `advise()`
 * gebruikt; de aftelling staat nu in `DecisionBand` en nergens anders.
 *
 * `Banden: wisselen` is er ook uit: dat was een vast label dat bij een verse set
 * gewoon onwaar was. Wat een band moet doen hangt aan zijn graad en staat in de
 * beslissingsband. Wat hier overblijft is pitstraat, pitactie en coureurwissel.
 */
export const PitStrategyBlock = ({ strategy, driverName, nextDriverName, pitLoss, learnedLoss, sectorClock }: Props) => {
  const lossDisplay = pickPitLossDisplay(learnedLoss);
  if (!strategy) {
    return (
      <div className="rounded-lg border border-dashed border-white/10 bg-white/[0.02] p-4 text-center">
        <p className="text-sm text-gray-500">Geen strategie — wacht op telemetrie</p>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-orange-500/30 p-4">
      <h3 className="mb-2 text-[10px] font-black uppercase tracking-widest text-orange-400">Pitstraat en wissel</h3>
      <div className="mb-3 flex gap-2 text-sm">
        <ActionItem label="Coureur" value={driverName ?? "—"} />
        {nextDriverName && <ActionItem label="Gepland" value={nextDriverName} />}
      </div>

      {/* Punt 9: gemeten tijd in de pitstraat. Geen meting = geen getal.
          Dit is BLOOT: service zit erin. Daarom staat de mediaan apart van het
          model en is de laatste stop een eigen benchmark, geen netto verlies. */}
      <div className="mb-2 flex items-baseline justify-between gap-2 text-[11px]">
        <span className="text-[10px] font-bold uppercase tracking-widest text-gray-500">Pitstraat · mediaan (bruto)</span>
        {pitLoss?.pitLaneSeconds != null ? (
          <span
            className="font-bold text-white"
            title={`Mediaan van ${pitLoss.sampleCount} gemeten ${pitLoss.sampleCount === 1 ? "stop" : "stops"} · service inbegrepen · aparte benchmark, niet het strategiemodel`}
          >
            {pitLoss.pitLaneSeconds.toFixed(1)} s
            <span className="ml-1 font-normal text-gray-500">
              ({pitLoss.sampleCount} {pitLoss.sampleCount === 1 ? "stop" : "stops"})
            </span>
          </span>
        ) : (
          <span className="text-gray-500">nog niet gemeten</span>
        )}
      </div>

      {lossDisplay && (
        <div
          className="mb-2 flex items-baseline justify-between gap-2 text-[11px]"
          data-learned-pit-loss={lossDisplay.seconds}
          data-learned-pit-loss-kind={lossDisplay.kind}
        >
          <span className="text-[10px] font-bold uppercase tracking-widest text-gray-500">Pitverlies</span>
          <span className={lossDisplay.kind === "personal" ? "font-bold text-emerald-300" : "font-bold text-sky-300"}>
            {lossDisplay.seconds.toFixed(1)} s
            <span className="ml-1 font-normal text-gray-500">{lossDisplay.kind === "personal" ? "eigen" : "circuit"}</span>
          </span>
        </div>
      )}
      {lossDisplay && <PitPoolingToggle />}
      <PitSectorClockLine raw={sectorClock} />

      {pitLoss?.lastStop?.seconds != null && (
        <div
          className="mb-2 flex items-baseline justify-between gap-2 text-[11px]"
          data-pit-gross-benchmark="last-stop"
          data-pit-gross-seconds={pitLoss.lastStop.seconds}
        >
          <span className="text-[10px] font-bold uppercase tracking-widest text-gray-500">Laatste stop (bruto)</span>
          <span className="font-bold text-sky-200" title="Bruto pit-in tot pit-uit, service inbegrepen. Niet opgeteld bij het model en geen netto raceverlies.">
            {pitLoss.lastStop.seconds.toFixed(1)} s
          </span>
        </div>
      )}

    </div>
  );
};

const ActionItem = ({ label, value }: { label: string; value: React.ReactNode }) => (
  <div className="flex-1 rounded-lg bg-black/30 px-2.5 py-1.5 text-center min-w-0">
    <div className="text-[10px] font-bold uppercase tracking-widest text-gray-500">{label}</div>
    <div className="mt-0.5 font-bold text-white text-xs">{value}</div>
  </div>
);