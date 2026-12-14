import { median } from "./fuelModel";
import type {
  FuelToFinishEstimate,
  FuelToFinishInput,
  FuelToFinishReason,
} from "./types";

/**
 * Brandstof tot de finish, gerekend uit tijd in plaats van rondes.
 *
 * De strategierij vult `fuel_to_finish_litres` alleen als de connector een
 * betrouwbaar `sessionLapsRemaining` levert. Bij een tijdrace is dat veld leeg
 * (122 van de 139 catalogus-events), dus stond het getal permanent op null
 * terwijl de resterende sessietijd en het verbruik er wel waren.
 *
 * Daarom rekenen we het hier zelf uit:
 *
 *     liters = (resterende seconden / gemiddelde rondetijd) * verbruik per ronde
 *
 * De tank is de bovengrens voor wat er in één keer bij kan, niet voor de
 * resterende afstand: over vier uur is de behoefte groter dan één tank, en dat
 * mag je niet wegpoetsen. Daarom staan `litres` (de hele afstand) en
 * `litresWithinTank` (wat er nu bij past) naast elkaar.
 *
 * Ontbreekt er invoer, dan is er geen getal. Een half ingevulde formule levert
 * geen schatting maar een verzinsel. Een klok op nul is geen finish: de laatste
 * ronde loopt dan nog. Alleen een expliciet bewezen finish (`finished`) geeft
 * nul liter.
 */

const leeg = (reasonCode: FuelToFinishReason, reason: string): FuelToFinishEstimate => ({
  lapsRemaining: null,
  litres: null,
  litresWithinTank: null,
  sufficient: null,
  reasonCode,
  reason,
});

const positief = (waarde: number | null | undefined): waarde is number =>
  typeof waarde === "number" && Number.isFinite(waarde) && waarde > 0;

const nietNegatief = (waarde: number | null | undefined): waarde is number =>
  typeof waarde === "number" && Number.isFinite(waarde) && waarde >= 0;

/** Rondt op twee decimalen: genoeg voor liters, geen ruis in de tests. */
const afronden = (waarde: number): number => Math.round(waarde * 100) / 100;

const voldoende = (fuelLitres: number | null | undefined, litres: number): boolean | null =>
  typeof fuelLitres === "number" && Number.isFinite(fuelLitres) ? fuelLitres + 1e-9 >= litres : null;

/** Filter before taking a median. A majority of pit laps must not define
 * the reference. A session best is an exclusion bound, never a second lap. */
export function representativeLapTimes(
  lapSeconds: ReadonlyArray<number | null | undefined> | null | undefined,
  sessionBest?: number | null,
): number[] {
  const sorted = (lapSeconds ?? []).filter(positief).sort((a,b) => a-b);
  if (sorted.length < 2) return [];
  const fastest = positief(sessionBest) ? Math.min(sorted[0], sessionBest) : sorted[0];
  const consistent = sorted.filter(s => s <= fastest * 1.25);
  // Two similar pit laps are not independent pace evidence. Without a
  // session reference require three clean passages even for a provisional estimate.
  return consistent.length >= (positief(sessionBest) ? 2 : 3) ? consistent : [];
}

export function averageLapSecondsFromLaps(
  lapSeconds: ReadonlyArray<number | null | undefined> | null | undefined,
  sessionBest?: number | null,
): number | null {
  return median(representativeLapTimes(lapSeconds, sessionBest));
}

export function estimateFuelToFinish(input: FuelToFinishInput): FuelToFinishEstimate {
  const { remainingSeconds, averageLapSeconds, fuelPerLap } = input;
  const reserve =
    typeof input.reserveLaps === "number" && Number.isFinite(input.reserveLaps) && input.reserveLaps >= 0
      ? input.reserveLaps
      : 0;

  // Echte finish: de race is voorbij, dus er hoeft geen brandstof meer bij.
  // Alleen een expliciet bewijs uit de finishhorizon mag dit zeggen.
  if (input.finished === true) {
    return {
      lapsRemaining: 0,
      litres: 0,
      litresWithinTank: positief(input.tankCapacityLitres) ? 0 : null,
      sufficient: typeof input.fuelLitres === "number" && Number.isFinite(input.fuelLitres) ? true : null,
      reasonCode: "race_finished",
      reason: "De race is gefinisht; er hoeft geen brandstof meer bij.",
      phase: "finished",
      lapsRange: input.lapsRange ?? { low: 0, high: 0 },
      litresWithReserve: 0,
      reserveLaps: reserve,
      finished: true,
    };
  }

  // Afstandsrace: het aantal rondes is dan de bron, niet de klok. Nul rondes is
  // een geldige meting (de raceafstand is voltooid), geen ontbrekende invoer.
  const afstand = input.lapsRemaining;
  const opAfstand = nietNegatief(afstand);

  if (
    !opAfstand &&
    (typeof remainingSeconds !== "number" || !Number.isFinite(remainingSeconds) || remainingSeconds < 0)
  ) {
    return input.noDistance
      ? leeg("no_race_limit", "Geen geldige raceafstand; brandstof tot de finish is niet te berekenen.")
      : input.noReferenceLap
      ? leeg("no_average_lap", "Geen gemiddelde rondetijd; brandstof tot de finish is niet te berekenen.")
      : leeg(
          "no_time_remaining",
          "Geen resterende sessietijd; brandstof tot de finish is niet te berekenen.",
        );
  }

  // De klok staat op nul maar de auto is nog niet over de lijn: de laatste
  // ronde telt nog. Dat is één volle ronde als de positie op de ronde onbekend
  // is; de finishhorizon geeft hem nauwkeuriger door als `lapsRemaining`.
  if (!opAfstand && remainingSeconds === 0) {
    if (!positief(fuelPerLap)) {
      return leeg("no_consumption", "Geen verbruik per ronde; brandstof tot de finish is niet te berekenen.");
    }
    const litres = afronden(fuelPerLap);
    return {
      lapsRemaining: 1,
      litres,
      litresWithinTank: positief(input.tankCapacityLitres) ? Math.min(litres, input.tankCapacityLitres) : null,
      sufficient: voldoende(input.fuelLitres, litres),
      reasonCode: "last_lap",
      reason: `De sessieklok staat op nul; de laatste ronde telt nog: ${litres.toFixed(1)} L nodig.`,
      phase: "last_lap",
      lapsRange: { low: 0, high: 1 },
      litresWithReserve: afronden((1 + reserve) * fuelPerLap),
      reserveLaps: reserve,
      finished: false,
    };
  }

  if (!opAfstand && !positief(averageLapSeconds)) {
    return leeg(
      "no_average_lap",
      "Geen gemiddelde rondetijd; brandstof tot de finish is niet te berekenen.",
    );
  }

  if (!positief(fuelPerLap)) {
    return leeg("no_consumption", "Geen verbruik per ronde; brandstof tot de finish is niet te berekenen.");
  }

  // iRacing stopt de race voor iedereen op het moment dat de leider de
  // finish bereikt: wie een ronde achterligt rijdt die ronde niet meer.
  // Daarom zijn er twee grenzen en telt de kortste:
  //   - de sessieklok (wat de leider nog te gaan heeft)
  //   - je eigen resterende afstand (alleen bindend als je op de kop rijdt)
  const rondesUitTijd =
    typeof remainingSeconds === "number" && Number.isFinite(remainingSeconds) && positief(averageLapSeconds)
      ? remainingSeconds / averageLapSeconds
      : null;
  const rondes = opAfstand
    ? Math.min(afstand as number, rondesUitTijd ?? Number.POSITIVE_INFINITY)
    : (rondesUitTijd as number);
  const litres = afronden(rondes * fuelPerLap);
  const tank = input.tankCapacityLitres;
  const bovengrens = input.upperBound ? " (bovengrens: de leider is onbekend)" : "";
  const rondesLabel = `${Math.ceil(rondes)} ${Math.ceil(rondes) === 1 ? "ronde" : "rondes"}`;

  return {
    lapsRemaining: Math.ceil(rondes),
    litres,
    litresWithinTank: positief(tank) ? Math.min(litres, tank) : null,
    // Nul liter is een geldige meting (lege tank) en dus "niet voldoende",
    // geen ontbrekende invoer.
    sufficient: voldoende(input.fuelLitres, litres),
    reasonCode: "ok",
    reason:
      opAfstand
        ? `${rondesLabel} tot de finish: ${litres.toFixed(1)} L nodig${bovengrens}.`
        : `${rondesLabel} te gaan bij ${Math.round(averageLapSeconds as number)} s per ronde: ${litres.toFixed(1)} L nodig${bovengrens}.`,
    phase: input.phase ?? "racing",
    lapsRange: input.lapsRange ?? null,
    litresWithReserve: afronden((rondes + reserve) * fuelPerLap),
    reserveLaps: reserve,
    finished: false,
  };
}