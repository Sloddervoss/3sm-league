import { advise, referenceLapSeconds } from "./advise";
import { compareFuelRace, type FuelRaceInput } from "./fuelScenarios";
import { projectRejoin, type RejoinInput } from "./rejoin";
import { compareTyreStop, type TyreStopInput } from "./tyreStopDecision";
import { compareHandoff, type HandoffInput } from "./rotationHandoff";
import type { StrategySnapshot } from "./types";
import { MIN_PIT_LANE_SECONDS, MAX_PIT_LANE_SECONDS } from "./pitStops";

type Identity = FuelRaceInput["scope"];
type Evidence<T> = {
  scope: string; key: string; identity: Identity; verified: boolean; knownAtMs: number; value: T;
};
type Cost = { fullFill: boolean; green: boolean; gross: number; stretch: number; section: string; referenceSection: string };
export interface SpotterFrame {
  scope: string; key: string; identity: Identity; verified: boolean; nowMs: number;
  snapshot: StrategySnapshot;
  fuel?: Evidence<NonNullable<FuelRaceInput["saving"]>>;
  cost?: Evidence<Cost>;
  traffic?: Evidence<RejoinInput>;
  tyres?: Evidence<TyreStopInput>;
  handoff?: Evidence<HandoffInput>;
}
type Switches = Partial<Record<"fuel" | "traffic" | "tyres" | "handoff", boolean>>;
const key = (v: string) => typeof v === "string" && v.trim() === v && v.length > 0;

function read<T>(frame: SpotterFrame, row?: Evidence<T>): T | null {
  if (row?.verified !== true || !key(frame.scope) || !key(frame.key) || row.scope !== frame.scope || row.key !== frame.key ||
      !Number.isSafeInteger(frame.nowMs) || !Number.isSafeInteger(row.knownAtMs) || row.knownAtMs < 0 || row.knownAtMs > frame.nowMs ||
      !(["driver", "car", "layout", "conditions"] as const).every(k => key(frame.identity?.[k]) && frame.identity[k] === row.identity?.[k])) return null;
  return row.value ?? null;
}
function netCost(cost: Cost | null) {
  if (cost?.fullFill !== true || cost.green !== true || !key(cost.section) || cost.section !== cost.referenceSection ||
      !Number.isFinite(cost.gross) || cost.gross < MIN_PIT_LANE_SECONDS || cost.gross > MAX_PIT_LANE_SECONDS ||
      !Number.isFinite(cost.stretch) || cost.stretch <= 0 || cost.stretch >= cost.gross) return null;
  return cost.gross - cost.stretch;
}

/** Offline only. Input contract: independently qualified replay records, not raw RPC
 * rows. This checks linkage, not authenticity. Never writes or promotes a result. */
export function replaySpotter(frame: SpotterFrame, switches: Switches = {}) {
  const s = frame.snapshot;
  const core = advise(s);
  function compare<T>(name: keyof Switches, calculate: () => T | null) {
    try {
      if (switches[name] !== true) return { status: "disabled", value: null } as const;
      const valid = frame.verified === true && Number.isFinite(s.sampleAgeSeconds) && s.sampleAgeSeconds >= 0 &&
        s.sampleAgeSeconds <= 5 && core.finish?.finished !== true;
      const value = valid ? calculate() : null;
      return { status: value == null ? "refused" : "compared", value } as const;
    } catch {
      return { status: "error", value: null } as const;
    }
  }
  const fuel = compare("fuel", () => {
    const saving = read(frame, frame.fuel);
    if (!saving || !core.finish || core.decision === "NO_ADVICE") return null;
    const result = compareFuelRace({ enabled: true, scope: frame.identity, saving,
      measuredFullStopLossSeconds: netCost(read(frame, frame.cost)), paceConfirmed: s.paceConfirmed,
      sessionMaxLitres: s.sessionFuelLimitLitres ?? null,
      horizon: { ...s, averageLapSeconds: referenceLapSeconds(s), fuelPerLap: core.fuel.perLap,
        reserveLaps: core.finish.reserveLaps } });
    return result?.saving && result.laps === core.finish.laps ? result : null;
  });
  const traffic = compare("traffic", () => {
    const field = read(frame, frame.traffic);
    return field?.frame === frame.key && field.startLap === s.lapsCompleted ? projectRejoin({ ...field, enabled: true }) : null;
  });
  const tyres = compare("tyres", () => {
    const set = read(frame, frame.tyres);
    return set?.scope === frame.scope && set.currentLap === s.lapsCompleted && set.nowMs === frame.nowMs
      ? compareTyreStop({ ...set, enabled: true }) : null;
  });
  const handoff = compare("handoff", () => {
    const plan = read(frame, frame.handoff);
    if (!plan || plan.scope !== frame.scope || !Number.isFinite(s.raceClockSeconds) ||
        plan.now <= 0 || plan.now !== Math.floor(s.raceClockSeconds) ||
        (plan.actual && plan.actual.driver !== frame.identity.driver)) return null;
    return compareHandoff({ ...plan, enabled: true });
  });
  return { core, fuel, traffic, tyres, handoff, eligibleForPromotion: false as const };
}