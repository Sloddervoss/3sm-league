import { exactMicrolitres, fuelBalance } from "./fuelModel";
import { MAX_PIT_LANE_SECONDS } from "./pitStops";
import { resolveFinishHorizon, type FinishHorizonInput } from "./finish";

/**
 * Brandstofscenario's naast de bestaande "tot de finish"-berekening.
 *
 * De bestaande laag zegt hoeveel liter er tot de finish nodig is. Een team aan de
 * muur wil daarnaast drie dingen weten:
 *
 *   1. welk verbruik ik maximaal mag rijden om het met de brandstof die er nu in
 *      zit te halen (het doel),
 *   2. of ik een ronde extra kan doorrijden voordat ik naar binnen moet,
 *   3. hoeveel liter ik tekortkom of overhoud.
 *
 * Alles rekent met dezelfde reserve als `fuelToAddForFinish` (standaard een halve
 * ronde). Ontbreekt een van de invoerwaarden, dan is er geen scenario: liever geen
 * getal dan een getal dat niet klopt.
 */

export const DEFAULT_RESERVE_LAPS = 0.5;

export interface FuelScenarioInput {
  /** Nu in de tank, in liters. */
  fuelLitres: number | null;
  /** Verbruik per ronde; pessimistische schatting uit de meetlaag. */
  perLap: number | null;
  /** Nog te rijden rondes tot de finish. */
  lapsRemaining: number | null;
  /** Tankinhoud, alleen gebruikt om te melden dat een stop niet toereikend is. */
  tankCapacityLitres?: number | null;
  reserveLaps?: number;
}

export type FuelVerdict = "tekort" | "op_schema" | "extra_ronde" | "onbekend";

export interface FuelScenarios {
  /** Maximaal verbruik per ronde om de finish met de huidige tank te halen. */
  targetPerLap: number | null;
  /** Positief = over, negatief = tekort, in liters. */
  surplusLitres: number | null;
  /** Hele rondes die je verder komt dan de finishafstand (0 als geen). */
  extraLaps: number | null;
  /** Liters die één extra ronde kost. */
  fuelPerExtraLap: number | null;
  /** Past het tekort in één tankstop? Null als het tekort of de tank onbekend is. */
  fitsInOneStop: boolean | null;
  /** De gebruikte reserve, zodat de UI hem kan benoemen. */
  reserveLaps: number;
  verdict: FuelVerdict;
  reason: string;
}

const pos = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const round2 = (value: number) => Math.round(value * 100) / 100;

const leeg = (reason: string, reserveLaps = DEFAULT_RESERVE_LAPS): FuelScenarios => ({
  targetPerLap: null,
  surplusLitres: null,
  extraLaps: null,
  fuelPerExtraLap: null,
  fitsInOneStop: null,
  reserveLaps,
  verdict: "onbekend",
  reason,
});

/**
 * Een bovengrens mag nooit door afronding omhoog schuiven: 3,010 L/ronde bij 31,56 L
 * zou meer vragen dan er is. Daarom naar beneden op milliseconden.
 */
const floor3 = (value: number) => Math.floor(value * 1000) / 1000;

export function fuelScenarios(input: FuelScenarioInput, english = false): FuelScenarios {
  const { fuelLitres, perLap, lapsRemaining } = input;
  const reserve = typeof input.reserveLaps === "number" && Number.isFinite(input.reserveLaps) && input.reserveLaps >= 0
    ? input.reserveLaps
    : DEFAULT_RESERVE_LAPS;

  if (typeof lapsRemaining !== "number" || !Number.isFinite(lapsRemaining) || lapsRemaining <= 0) {
    return leeg("Geen resterende afstand; scenario's zijn niet te berekenen.", reserve);
  }
  if (!pos(perLap)) {
    return leeg("Geen verbruik per ronde; scenario's zijn niet te berekenen.", reserve);
  }
  // Nul liter is een geldige meting (lege tank), geen ontbrekende invoer.
  if (typeof fuelLitres !== "number" || !Number.isFinite(fuelLitres) || fuelLitres < 0) {
    return leeg("Geen brandstofmeting; scenario's zijn niet te berekenen.", reserve);
  }

  const metReserve = lapsRemaining + reserve;
  const { surplus, wholeLaps: extra } = fuelBalance(fuelLitres, perLap, metReserve);
  const volume = exactMicrolitres(fuelLitres);
  const targetPerLap = volume != null && Number.isSafeInteger(metReserve * 2)
    ? Math.floor(volume / (metReserve * 1000)) / 1000
    : floor3(fuelLitres / metReserve);
  const tank = input.tankCapacityLitres;
  const fits = surplus >= 0 ? true : pos(tank) ? Math.abs(surplus) <= tank : null;

  if (surplus < 0) {
    const tekort = -surplus < 0.1 ? "<0.1" : (-surplus).toFixed(1);
    return {
      targetPerLap,
      surplusLitres: surplus,
      extraLaps: 0,
      fuelPerExtraLap: Math.floor(perLap * 1000) / 1000,
      fitsInOneStop: fits,
      reserveLaps: reserve,
      verdict: "tekort",
      reason: english ? `${tekort} L short of the finish at ${perLap.toFixed(3)} L/lap.`
        : `${tekort} L tekort voor de finish bij ${perLap.toFixed(3)} L/ronde.`,
    };
  }

  if (extra >= 1) {
    return {
      targetPerLap,
      surplusLitres: round2(surplus),
      extraLaps: extra,
      fuelPerExtraLap: Math.floor(perLap * 1000) / 1000,
      fitsInOneStop: fits,
      reserveLaps: reserve,
      verdict: "extra_ronde",
      reason: english ? `Fuel for ${extra} extra ${extra === 1 ? "lap" : "laps"} after the finish; ${round2(surplus).toFixed(1)} L left.`
        : `Brandstof voor ${extra} ${extra === 1 ? "ronde" : "rondes"} voorbij de finish; ${round2(surplus).toFixed(1)} L over.`,
    };
  }

  return {
    targetPerLap,
    surplusLitres: round2(surplus),
    extraLaps: 0,
    fuelPerExtraLap: Math.floor(perLap * 1000) / 1000,
    fitsInOneStop: fits,
    reserveLaps: reserve,
    verdict: "op_schema",
    reason: english ? `Just enough: ${round2(surplus).toFixed(1)} L left, no full extra lap.`
      : `Net voldoende: ${round2(surplus).toFixed(1)} L over, geen hele ronde extra.`,
  };
}
type FuelScope = Record<"car" | "layout" | "driver" | "conditions", string>;

function sameScope(a?: FuelScope, b?: FuelScope) {
  return (["car", "layout", "driver", "conditions"] as const).every(key =>
    typeof a?.[key] === "string" && a[key].trim().length > 0 && a[key] === b?.[key]);
}

export interface FuelRaceInput {
  scope: FuelScope;
  enabled?: boolean;
  horizon: FinishHorizonInput;
  paceConfirmed?: boolean;
  sessionMaxLitres: number | null;
  /** Net loss for comparable full fills, including service, not lane duration. */
  measuredFullStopLossSeconds?: number | null;
  saving?: {
    scope: FuelScope;
    measuredPerLap: number;
    measuredPenaltySecondsPerLap?: number | null;
    continuesAfterStop?: boolean;
  } | null;
}

// Offline, whole laps between pit opportunities. Keep the reserve once, at finish.
// A last splash is an alternative volume at the same stop, not a stop saved.
function simulateFills(laps: number, reserve: number, fuel: number, capacity: number,
  firstRate: number, laterRate: number) {
  // Conservative fixed point: never add usable fuel or understate consumption.
  // Round-trip check keeps exact decimals even when multiplication drifts one ulp.
  const scale = 1_000_000;
  function units(x: number, up: boolean) {
    const nearest = Math.round(x * scale);
    if (nearest / scale === x) return nearest;
    return up ? Math.ceil(x * scale) : Math.floor(x * scale);
  }
  if (reserve > 1000) return null;
  fuel = units(fuel, false);
  capacity = units(capacity, false);
  firstRate = units(firstRate, true);
  laterRate = units(laterRate, true);
  const required = (distance: number, rate: number) =>
    distance * rate + Math.ceil(reserve * rate);
  if (required(1, laterRate) > capacity) return null;
  if (required(laps, firstRate) <= fuel) {
    return { stops: 0, firstLaps: laps, finalAdd: 0, splash: 0 };
  }
  const firstLaps = Math.min(laps - 1, Math.floor(fuel / firstRate));
  if (firstLaps < 1) return null; // No proof of a box available before the next crossing.
  const fullLaps = Math.floor(capacity / laterRate);
  let remaining = laps - firstLaps;
  let arrival = fuel - firstLaps * firstRate;
  let stops = 1;
  while (required(remaining, laterRate) > capacity) {
    const stint = Math.min(remaining - 1, fullLaps);
    if (stint < 1) return null;
    remaining -= stint;
    arrival = capacity - stint * laterRate;
    stops++;
  }
  const splash = required(remaining, laterRate) - arrival;
  if (arrival < 0 || splash <= 0 || splash > capacity - arrival) return null;
  return { stops, firstLaps, finalAdd: (capacity - arrival) / scale, splash: splash / scale };
}

/** Internal paired replay. Never supplies an alternative decision to advise(). */
export function compareFuelRace(input: FuelRaceInput | null) {
  if (input?.enabled !== true || !input.horizon) return null;
  const { fuelLitres: fuel, fuelPerLap: rate, reserveLaps: reserve } = input.horizon;
  const capacity = input.sessionMaxLitres;
  if (!pos(capacity) || capacity > 1000 || !pos(rate) || rate < 0.2 || rate > 15 ||
      typeof fuel !== "number" || !Number.isFinite(fuel) || fuel < 0 || fuel > capacity ||
      typeof reserve !== "number" || !Number.isFinite(reserve) || reserve < 0) return null;
  const { laps, basis, finished } = resolveFinishHorizon(input.horizon);
  if (finished || !pos(laps) || !Number.isSafeInteger(laps) || laps >= 32767 || basis === "none" ||
      (basis !== "distance" && input.paceConfirmed !== true)) return null;
  const normal = simulateFills(laps, reserve, fuel, capacity, rate, rate);
  if (!normal) return null;
  const targetPerLap = fuelScenarios({ fuelLitres: fuel, perLap: rate,
    lapsRemaining: laps, reserveLaps: reserve }).targetPerLap;
  const regime = input.saving;
  const savingRate = regime?.measuredPerLap;
  const saved = sameScope(input.scope, regime?.scope) && regime && pos(savingRate) && savingRate >= 0.2 && savingRate < rate
    ? simulateFills(laps, reserve, fuel, capacity, savingRate,
      regime.continuesAfterStop === true ? savingRate : rate) : null;
  const savingLaps = regime?.continuesAfterStop === true ? laps : saved?.firstLaps ?? 0;
  const cost = input.measuredFullStopLossSeconds;
  const penalty = regime?.measuredPenaltySecondsPerLap;
  // Offline plausibility policy: net loss cannot exceed total lane time;
  // larger pace deltas are not classified as intentional saving in this replay.
  const gain = saved && pos(cost) && cost <= MAX_PIT_LANE_SECONDS &&
    typeof penalty === "number" && Number.isFinite(penalty) && penalty >= 0 && penalty <= 30
    ? (normal.stops - saved.stops) * cost - savingLaps * penalty : null;
  return { laps, reserve, targetPerLap,
    normal: { stops: normal.stops, finalAdd: normal.finalAdd },
    shortFill: { stops: normal.stops, finalAdd: normal.splash },
    saving: saved && savingLaps > 0 ? { stops: saved.stops, savingLaps,
      fewerStops: saved.stops < normal.stops, gainSeconds: gain != null && gain > 0 ? gain : null } : null };
}
export type FuelRaceComparison = ReturnType<typeof compareFuelRace>;
