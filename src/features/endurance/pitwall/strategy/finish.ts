import type { LapRange } from "./tyreGrade";

/**
 * De finishhorizon.
 *
 * Eén vraag, één antwoord: wanneer is de race voor deze auto voorbij? De klok,
 * de raceafstand, de positie van de leider en de laatste ronde zijn geen vier
 * losse schattingen maar één horizon. Band, pitwindow, brandstof tot de finish,
 * verbruik, reserve en het aantal stops lezen allemaal hetzelfde getal.
 *
 * Alleen het definitieve sessie-einde of de voltooide eigen raceafstand
 * bewijst de finish. De sessievlag kan al voor de leider gelden. Een klok die
 * op nul staat betekent dat de laatste ronde nog loopt; een geplande duur is
 * geen resterende tijd; een ontbrekende leider maakt het getal een benoemde
 * bovengrens in plaats van een schijnzekere finish.
 */

export type FinishBasis = "clock" | "distance" | "both" | "none";

/** Waar de auto in de finish staat. */
export type FinishPhase = "racing" | "last_lap" | "finished" | "unknown";

export type FinishReason =
  | "ok"
  | "last_lap"
  | "finished"
  | "finish_pending"
  | "no_clock"
  | "no_reference_lap"
  | "no_distance"
  | "no_leader";

export interface FinishHorizonInput {
  /** Actuele resterende sessietijd; nul is een meting, null is onbekend. */
  sessionTimeRemainingSeconds?: number | null;
  /** Resterende raceafstand volgens de connector (leider-gebaseerd). */
  sessionLapsRemaining?: number | null;
  /** Geldige racegrens uit de catalogus/planning. */
  plannedLaps?: number | null;
  /** Afgelegde rondes van deze auto. */
  lapsCompleted?: number | null;
  /** Afgelegde rondes van de leider, uit de tegenstandersnapshot. */
  leaderLapsCompleted?: number | null;
  /** Voortgang van de leider in de huidige ronde (0..1). */
  leaderLapDistancePct?: number | null;
  /** Voortgang van deze auto in de huidige ronde (0..1). */
  lapDistancePct?: number | null;
  /** V3: checkered betreft de sessie, cool_down bewijst het einde. */
  sessionState?: string | null;
  /**
   * Alleen om een tijdrace van een afstandsrace te onderscheiden als de klok
   * ontbreekt. De duur zelf wordt nooit als resterende tijd gebruikt.
   */
  plannedDurationMinutes?: number | null;
  /** Gemiddelde rondetijd; nodig om de klok naar rondes te vertalen. */
  averageLapSeconds?: number | null;
  /** Pessimistisch verbruik per ronde; alleen voor de liters in de horizon. */
  fuelPerLap?: number | null;
  /** Huidige tankinhoud; alleen voor het oordeel "voldoende". */
  fuelLitres?: number | null;
  /** Reserve in rondes; dezelfde waarde als het advies gebruikt. */
  reserveLaps?: number;
  /** Rondes die de huidige tank nog meegaat, voor het aantal stops. */
  lapsOnFuel?: number | null;
  /** Rondes die een volle tank meegaat, voor het aantal stops. */
  stintCapacityLaps?: number | null;
}

export interface FinishHorizon {
  basis: FinishBasis;
  phase: FinishPhase;
  /** Rondes tot de finish voor band, venster en UI (naar boven afgerond). */
  laps: number | null;
  /** Onafgeronde afstand ter toelichting; brandstof wordt op hele rondes begroot. */
  exactLaps: number | null;
  /** Verdedigbaar bereik: low = vroegst mogelijke finish, high = laatste. */
  range: LapRange | null;
  /** Liters tot de finish, exclusief reserve. */
  fuelLitres: number | null;
  /** Liters tot de finish, inclusief de reserve van deze momentopname. */
  fuelLitresWithReserve: number | null;
  /** Reserve waarmee gerekend is, in rondes. */
  reserveLaps: number;
  /** Resterende brandstofstops volgens dezelfde horizon; null als onbekend. */
  stopsRequired: number | null;
  /** Haalt de huidige tank de finish (zonder reserve)? Null zonder meting. */
  sufficient: boolean | null;
  /** Haalt de huidige tank de finish inclusief reserve? Null zonder meting. */
  sufficientWithReserve: boolean | null;
  /** Is de finish werkelijk bereikt (auto voorbij de lijn of sessie voorbij)? */
  finished: boolean;
  reasonCode: FinishReason;
  /** Eén zin die de UI letterlijk kan tonen. */
  reason: string;
}

const EPSILON = 1e-9;

const isGetal = (waarde: number | null | undefined): waarde is number =>
  typeof waarde === "number" && Number.isFinite(waarde);

const nietNegatief = (waarde: number | null | undefined): waarde is number =>
  isGetal(waarde) && waarde >= 0;

const positief = (waarde: number | null | undefined): waarde is number =>
  isGetal(waarde) && waarde > 0;

const fractie = (waarde: number | null | undefined): number | null =>
  isGetal(waarde) && waarde >= 0 && waarde <= 1 ? waarde : null;

const rond = (waarde: number): number => Math.round(waarde * 100) / 100;

const rondesLabel = (laps: number): string => `${laps} ${laps === 1 ? "ronde" : "rondes"}`;

const finalStates = new Set(["cool_down", "cooldown", "cool down", "cool-down"]);

interface Kandidaat {
  basis: Exclude<FinishBasis, "both" | "none">;
  phase: FinishPhase;
  exactLaps: number;
  range: LapRange | null;
  reasonCode: FinishReason;
  reason: string;
  finished?: boolean;
}

export function resolveFinishHorizon(input: FinishHorizonInput): FinishHorizon {
  const reserveLaps = isGetal(input.reserveLaps) && input.reserveLaps >= 0 ? input.reserveLaps : 0.5;
  const fuelPerLap = positief(input.fuelPerLap) ? input.fuelPerLap : null;
  const fuelLitres = nietNegatief(input.fuelLitres) ? input.fuelLitres : null;
  const pct = input.lapDistancePct === 1 ? null : fractie(input.lapDistancePct);
  const leaderPct = fractie(input.leaderLapDistancePct);
  const clock = nietNegatief(input.sessionTimeRemainingSeconds) && input.sessionTimeRemainingSeconds < 604800 ? input.sessionTimeRemainingSeconds : null;
  const afstandStand = positief(input.sessionLapsRemaining) && Number.isSafeInteger(input.sessionLapsRemaining) && input.sessionLapsRemaining < 32767 ? input.sessionLapsRemaining : null;
  const gepland = positief(input.plannedLaps) && Number.isSafeInteger(input.plannedLaps) && input.plannedLaps < 32767 ? input.plannedLaps : null;
  const gereden = nietNegatief(input.lapsCompleted) && Number.isSafeInteger(input.lapsCompleted) ? input.lapsCompleted : null;
  const leiderRondes = nietNegatief(input.leaderLapsCompleted) ? input.leaderLapsCompleted : null;
  const rondetijd = positief(input.averageLapSeconds) ? input.averageLapSeconds : null;

  const bouw = (kandidaat: Kandidaat | null, basis: FinishBasis, fallback: Pick<FinishHorizon, "reasonCode" | "reason">): FinishHorizon => {
    if (!kandidaat) {
      return {
        basis: "none",
        phase: "unknown",
        laps: null,
        exactLaps: null,
        range: null,
        fuelLitres: null,
        fuelLitresWithReserve: null,
        reserveLaps,
        stopsRequired: null,
        sufficient: null,
        sufficientWithReserve: null,
        finished: false,
        reasonCode: fallback.reasonCode,
        reason: fallback.reason,
      };
    }

    const exact = Math.max(0, kandidaat.exactLaps);
    // Rounding near the line is not evidence that we crossed it.
    const laps = kandidaat.finished ? 0 : Math.max(1, Math.ceil(exact - EPSILON));
    const nodig = fuelPerLap == null ? null : rond(laps * fuelPerLap);
    const nodigMetReserve = fuelPerLap == null ? null : kandidaat.finished ? 0 : rond((laps + reserveLaps) * fuelPerLap);
    const capaciteit = input.stintCapacityLaps;

    return {
      basis,
      phase: kandidaat.phase,
      laps,
      exactLaps: exact,
      range: kandidaat.range,
      fuelLitres: nodig,
      fuelLitresWithReserve: nodigMetReserve,
      reserveLaps,
      // Zelfde formule als computePitWindow, met dezelfde afgeronde horizon:
      // anders wijkt het aantal stops in de horizon af van het venster.
      stopsRequired:
        positief(capaciteit) && nietNegatief(input.lapsOnFuel)
          ? Math.ceil(Math.max(0, laps - input.lapsOnFuel) / capaciteit)
          : null,
      sufficient:
        fuelLitres == null || nodig == null ? null : fuelLitres + EPSILON >= nodig,
      sufficientWithReserve:
        fuelLitres == null || nodigMetReserve == null ? null : fuelLitres + EPSILON >= nodigMetReserve,
      finished: kandidaat.finished === true,
      reasonCode: kandidaat.reasonCode,
      reason: kandidaat.reason,
    };
  };

  const state = typeof input.sessionState === "string" ? input.sessionState.trim().toLowerCase() : "";
  if (finalStates.has(state)) {
    return bouw(
      {
        basis: "distance",
        phase: "finished",
        exactLaps: 0,
        range: { low: 0, high: 0 },
        reasonCode: "finished",
        reason: "De finishvlag is gevallen; de race is voorbij.",
        finished: true,
      },
      "none",
      { reasonCode: "finished", reason: "De finishvlag is gevallen; de race is voorbij." },
    );
  }

  // Checkered does not identify which car has crossed. Do not invent a
  // remaining lap, a new stop or a positive finish claim while waiting.
  if (state === "checkered" && (gereden == null || gepland == null || gereden < gepland || afstandStand != null)) {
    return bouw(null, "none", {
      reasonCode: "finish_pending",
      reason: "Finishvlag getoond. Eigen finish nog niet bevestigd.",
    });
  }

  // Een losse nul kan ook een ontbrekende limiet betekenen. Alleen de
  // eigen voltooide afstand of een finishstatus bewijst de finish.
  /**
   * De afstandskandidaat. De connectorwaarde (`sessionLapsRemaining`) is
   * leider-gebaseerd en telt hele rondes; die gaat voor. Zonder dat veld
   * gebruiken we de geldige racegrens en de positie van de leider. Is de leider
   * onbekend, dan is de eigen restafstand een benoemde bovengrens: de race kan
   * eerder eindigen, nooit later.
   */
  const afstandsKandidaat = (): Kandidaat | null => {
    if (afstandStand != null && afstandStand > 0) {
      return {
        basis: "distance",
        phase: "racing",
        exactLaps: afstandStand,
        range: { low: Math.max(0, afstandStand - 1), high: afstandStand },
        reasonCode: "ok",
        reason: `De connector meldt ${rondesLabel(Math.ceil(afstandStand))} tot de finish.`,
      };
    }

    if (gepland == null || gereden == null) return null;

    const eigenAfstand = Math.max(0, gepland - gereden - (pct ?? 0));
    const eigenBereik: LapRange | null =
      pct == null ? { low: Math.max(0, gepland - gereden - 1), high: gepland - gereden } : null;

    // De eigen auto heeft de raceafstand voltooid: dat is de finish, ook
    // zonder aparte sessiestatus.
    if (gereden >= gepland) {
      return {
        basis: "distance",
        phase: "finished",
        exactLaps: 0,
        range: { low: 0, high: 0 },
        reasonCode: "finished",
        reason: "De raceafstand is voltooid; de race is voorbij.",
        finished: true,
      };
    }

    if (leiderRondes != null) {
      const leiderAfstand = Math.max(0, gepland - leiderRondes - (leaderPct ?? 0));
      // Een achterligger moet zelf de lijn nog passeren.
      if (leiderAfstand <= EPSILON) {
        return {basis:"distance", phase:"last_lap", exactLaps:1-(pct ?? 0),
          range:{low:0,high:1}, reasonCode:"last_lap", reason:"De leider is binnen; de eigen finish is nog niet bevestigd."};
      }
      const opKop = gereden >= leiderRondes;
      return {
        basis: "distance",
        phase: "racing",
        exactLaps: opKop ? eigenAfstand : leiderAfstand,
        range:
          (opKop ? pct : leaderPct) == null
            ? {
                low: Math.max(0, (opKop ? eigenAfstand : leiderAfstand) - 1),
                high: opKop ? eigenAfstand : leiderAfstand,
              }
            : null,
        reasonCode: "ok",
        reason: opKop
          ? `${rondesLabel(Math.ceil(eigenAfstand))} tot de finish.`
          : `De leider finisht over ${rondesLabel(Math.ceil(leiderAfstand))}; daar eindigt de race.`,
      };
    }

    return {
      basis: "distance",
      phase: "racing",
      exactLaps: eigenAfstand,
      range: eigenBereik,
      reasonCode: "no_leader",
      reason: `${rondesLabel(Math.ceil(eigenAfstand))} tot de finish (bovengrens: de leider is onbekend).`,
    };
  };

  /**
   * De tijds kandidaat. Een klok op nul is geen finish: de laatste ronde loopt
   * nog. Alleen de afstand tot de lijn telt dan, of één volle ronde als de
   * positie op de ronde onbekend is.
   */
  const tijdsKandidaat = (): Kandidaat | null => {
    if (clock == null) return null;

    if (clock === 0) {
      const rest = pct == null ? 1 : Math.max(0, 1 - pct);
      return {
        basis: "clock",
        phase: "last_lap",
        exactLaps: rest,
        range: pct == null ? { low: 0, high: 1 } : null,
        reasonCode: "last_lap",
        reason:
          pct == null
            ? "De sessieklok staat op nul; de laatste ronde loopt nog (maximaal één ronde)."
            : "De sessieklok staat op nul; de laatste ronde loopt nog.",
      };
    }

    if (rondetijd == null) return null;

    return {
      basis: "clock",
      phase: "racing",
      exactLaps: clock / rondetijd,
      range: null,
      reasonCode: "ok",
      reason: `De sessieklok geeft nog ${Math.round(clock)} s; dat is ${Math.ceil(clock / rondetijd)} rondes.`,
    };
  };

  const afstand = afstandsKandidaat();
  const tijd = tijdsKandidaat();

  // De kortste geldige grens wint. Tijd en afstand zijn geen alternatieven maar
  // twee randen van dezelfde finish; de race eindigt bij de eerste die bereikt
  // wordt.
  if (afstand && tijd) {
    const gekozen = tijd.exactLaps <= afstand.exactLaps ? tijd : afstand;
    return bouw(gekozen, "both", { reasonCode: "ok", reason: "De finish is bekend." });
  }
  if (afstand) return bouw(afstand, afstand.basis, { reasonCode: "ok", reason: "De finish is bekend." });
  if (tijd) return bouw(tijd, tijd.basis, { reasonCode: "ok", reason: "De finish is bekend." });

  // Geen horizon. Een ontbrekende duur is geen resterende tijd en een
  // ontbrekende afstand is geen finish: liever geen getal dan een verzonnen een.
  const duur =
    isGetal(input.plannedDurationMinutes) && input.plannedDurationMinutes > 0
      ? input.plannedDurationMinutes
      : null;

  if (clock == null && duur == null && gepland == null && afstandStand == null && (gereden ?? 0) > 0) {
    return bouw(null, "none", {
      reasonCode: "no_distance",
      reason: "Geen geldige raceafstand; de finish is niet te bepalen.",
    });
  }

  return bouw(null, "none", {
    reasonCode: clock != null ? "no_reference_lap" : "no_clock",
    reason:
      clock != null && rondetijd == null
        ? "Geen bruikbare rondetijd bij de sessieklok; de finish is niet te bepalen."
        : "Geen actuele sessieklok; de finish is niet te bepalen.",
  });
}