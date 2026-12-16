import { parseStopEvidence } from "../../../../../supabase/functions/_shared/stopEvidence";
import { allowedFuel, qualifyPassage } from "./pitPassage";
import { averageLapSecondsFromLaps } from "./fuelToFinish";
import { ownPosition } from "../standings";
import type { PitwallStrategyRow, V3Normalized } from "../pitwallHelpers";
import type { TyreSample } from "./tyreWear";
import type { TyreEstimate } from "./tyreGrade";
import type { StrategySnapshot } from "./types";

/**
 * Vertaalt wat de pitwall al binnenkrijgt naar de invoer van de rekenkern.
 *
 * Deze functie is bewust dom: geen fetch, geen formattering, geen aannames over
 * wat "er zou moeten zijn". Wat ontbreekt blijft null, en de motor weigert dan
 * advies in plaats van iets te verzinnen.
 */
export interface SnapshotInput {
  strategy: PitwallStrategyRow | null;
  v3: V3Normalized | null;
  /** Klok waarmee de leeftijd van de meting wordt bepaald. */
  nowMs?: number;
  /** Geplande afstand van het event, als die bekend is. */
  plannedLaps?: number | null;
  plannedDurationMinutes?: number | null;
  /** Gemeten pitverlies-basis; null zolang er geen stop is waargenomen. */
  pitLaneSeconds?: number | null;
  /** Bewezen servicevrije pitlanebasis; nooit de bruto servermediaan. */
  serviceFreePitLaneSeconds?: number | null;
  secondsPerLitre?: number | null;
  tyreSeconds?: number | null;
  reserveLaps?: number;
  /** Verbruik per ronde uit eerdere rondes, indien beschikbaar. */
  fuelPerLapSamples?: number[];
  /** Validated authorised learning upper bound. Never lowers the measured safety baseline. */
  learnedFuelVersion?: string | null;
  learnedFuelUpper?: number | null;
  /** Gemeten rondetijden; de mediaan daarvan is de gemiddelde rondetijd. */
  lapTimeSamples?: number[];
  excludeLastLap?: boolean;
  /** Al berekende gemiddelde rondetijd, als de aanroeper die zelf heeft. */
  averageLapSeconds?: number | null;
  /** Bandenslijtage per ronde, oud naar nieuw; leeg als er nog geen reeks is. */
  tyreSamples?: TyreSample[];
  /**
   * Het bandenbeeld uit de RPC (`tyre_estimate`, S2). Ontbreekt het veld — oude
   * server, of een event zonder ankertabel — dan blijft het null en valt de
   * motor terug op de live reeks. Nooit een leeg object dat als meting leest.
   */
  tyreEstimate?: TyreEstimate | null;
}

export function buildStrategySnapshot(input: SnapshotInput): StrategySnapshot {
  const { strategy, v3, nowMs = Date.now() } = input;

  const updatedAt = strategy?.updated_at ? Date.parse(strategy.updated_at) : NaN;
  const capturedAt = v3?.capturedAt ? Date.parse(v3.capturedAt) : NaN;
  // Leeftijd gaat over de telemetrie, niet over het moment waarop de server de
  // strategierij heeft bijgewerkt. Anders lijkt een oude meting vers zodra een
  // poll zonder frame de rij toch ververst.
  const laatsteMeting = Number.isFinite(capturedAt)
    ? capturedAt
    : Number.isFinite(updatedAt)
      ? updatedAt
      : null;

  const recentTeam = !v3 || (Number.isFinite(capturedAt) && Math.abs(capturedAt - updatedAt) < 10000);
  const capacity = v3?.fuel?.fuelCapacityLitres;
  const tankCapacity = typeof capacity === "number" && Number.isFinite(capacity) && capacity > 0 ? capacity : null;
  const reading = v3?.fuel?.fuelLitres ?? (recentTeam ? strategy?.current_fuel_litres : null);
  const fuelLitres = typeof reading === "number" && Number.isFinite(reading) && reading >= 0 &&
    (tankCapacity == null || reading <= tankCapacity) ? reading : null;

  const lapsCompleted =
    firstNumber(v3?.timing?.completedLaps, strategy?.last_completed_laps) ?? 0;

  // A run-wide average is descriptive only, not a current driver measurement.
  const plausible = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0.2 && v <= 15;
  const connector = v3?.fuel?.fuelPerLapLitres;
  const team = strategy?.fuel_per_lap_litres;
  const prior = plausible(connector) ? connector : recentTeam && plausible(team) ? team : null;

  const resterendeSeconden = firstNumber(v3?.session?.sessionTimeRemainingSeconds);

  /**
   * De finishbronnen uit het V3-contract. De connector levert de resterende
   * raceafstand (leider-gebaseerd); de tegenstanderssnapshot levert de positie
   * van de leider. Geen van beide wordt afgeleid uit ruwe rondes of een
   * persoonlijk leermodel: wat de bron niet zegt, blijft null.
   */
  const tegenstanders = Array.isArray(v3?.opponents) ? v3.opponents : [];
  const { overallPosition, conflict, player } = ownPosition(v3);
  const leiders = tegenstanders.filter(rij => rij.position === 1 && rij.connected !== false);
  const leiderIsSpeler = !conflict && overallPosition === 1 &&
    (leiders.length === 0 || (leiders.length === 1 && leiders[0] === player));
  const leiderRij = leiders.length === 1 && !leiders[0].isPlayer && overallPosition !== 1
    ? leiders[0] : null;

  const leaderLapsCompleted = leiderIsSpeler
    ? lapsCompleted
    : firstNumber(leiderRij?.lap);
  const leaderLapDistancePct = leiderIsSpeler
    ? firstNumber(v3?.track?.lapDistancePct)
    : firstNumber(leiderRij?.lapDistancePct);

  // Both sources report the remaining leader distance. Never add our own
  // completed laps and then subtract the leader's completed laps from it.
  const samePassage = recentTeam && Number.isSafeInteger(strategy?.last_completed_laps) &&
    strategy?.last_completed_laps === lapsCompleted;
  const sessionLapsRemaining = [v3?.session?.sessionLapsRemaining, samePassage ? strategy?.session_laps_remaining : null]
    .find((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n < 32767);
  const lapDistancePct = firstNumber(v3?.track?.lapDistancePct);
  const phase = typeof v3?.session?.sessionState === "string" ? v3.session.sessionState : null;
  const flagOnly = (phase === "racing" || phase === "unknown" || phase == null) &&
    Array.isArray(v3?.session?.flags) && v3.session.flags.includes("checkered");

  // Voorkeur voor een aangeleverde gemiddelde rondetijd; anders de mediaan van
  // de gemeten rondetijden. Zonder beide blijft het null en rekent de motor
  // niets uit.
  const gemiddeldeRonde =
    input.averageLapSeconds != null &&
    Number.isFinite(input.averageLapSeconds) &&
    input.averageLapSeconds > 0
      ? input.averageLapSeconds
      : averageLapSecondsFromLaps(input.lapTimeSamples, v3?.timing?.bestLapTimeSeconds);

  // RPC data must still refer to this exact reading, not a previous poll or a team fallback.
  const ageMs = nowMs - capturedAt;
  const stop = v3?.stopEvidence && ageMs >= 0 && ageMs < 3000 && phase === "racing" && !flagOnly &&
    typeof v3.session?.sessionType === "string" && v3.session.sessionType.toLowerCase() === "race" && v3.session.isInCar === true &&
    v3.session.pitLaneOpen === true && v3.track?.onPitRoad === false && fuelLitres != null
    ? parseStopEvidence(v3.stopEvidence, v3) : null;

  const lastLap = firstNumber(v3?.timing?.lastLapTimeSeconds);
  const bestLap = firstNumber(v3?.timing?.bestLapTimeSeconds);
  const slowLastLap = bestLap != null && bestLap > 0 && lastLap != null && lastLap > bestLap * 1.25;

  return {
    raceClockSeconds: firstNumber(v3?.session?.sessionTimeSeconds) ?? 0,
    lapsCompleted,
    // Rejected evidence must not return through the last-lap fallback.
    currentLapSeconds: slowLastLap || input.excludeLastLap || (Boolean(input.lapTimeSamples?.length) && gemiddeldeRonde == null) || v3?.track?.onPitRoad === true
      ? null : lastLap ?? null,
    // De klok die de connector zelf meestuurt is de enige bron die ook bij een
    // tijdrace zonder geplande duur bestaat.
    sessionTimeRemainingSeconds:
      resterendeSeconden != null && resterendeSeconden >= 0 ? resterendeSeconden : null,
    averageLapSeconds: gemiddeldeRonde,
    paceConfirmed: (bestLap != null && bestLap > 0) ||
      (input.averageLapSeconds != null && Number.isFinite(input.averageLapSeconds) && input.averageLapSeconds > 0),
    sessionLapsRemaining:
      sessionLapsRemaining != null && sessionLapsRemaining >= 0 ? sessionLapsRemaining : null,
    leaderLapsCompleted,
    leaderLapDistancePct,
    lapDistancePct:
      lapDistancePct != null && lapDistancePct >= 0 && lapDistancePct <= 1 ? lapDistancePct : null,
    sessionState: flagOnly ? "checkered" : phase,
    fuelLitres: fuelLitres ?? null,
    tankCapacityLitres: tankCapacity ?? null,
    pitPassage: stop ? qualifyPassage(stop) : null,
    sessionFuelLimitLitres: stop ? allowedFuel(stop, tankCapacity) : null,
    // PitSvFuel is a requested amount, not the increment supported by this car.
    fuelFillStepLitres: null,
    plannedLaps: input.plannedLaps ?? null,
    plannedDurationMinutes: input.plannedDurationMinutes ?? null,
    fuelPerLapSamples: input.fuelPerLapSamples ?? [],
    fuelPerLapPrior: prior,
    fuelPriorSource: prior == null ? undefined : plausible(connector) ? "connector" : "team",
    ...(input.learnedFuelVersion ? { learnedFuelVersion: input.learnedFuelVersion } : {}),
    ...(input.learnedFuelUpper != null ? { learnedFuelUpper: input.learnedFuelUpper } : {}),
    sampleAgeSeconds:
      laatsteMeting == null ? Number.POSITIVE_INFINITY : Math.max(0, (nowMs - laatsteMeting) / 1000),
    pitLaneSeconds: input.pitLaneSeconds ?? null,
    serviceFreePitLaneSeconds: input.serviceFreePitLaneSeconds ?? null,
    secondsPerLitre: input.secondsPerLitre ?? null,
    tyreSeconds: input.tyreSeconds ?? null,
    reserveLaps: input.reserveLaps,
    tyreSamples: input.tyreSamples ?? [],
    tyreEstimate: input.tyreEstimate ?? null,
    // Pitbox-fase: nodig voor de reparatiestrook, en alleen daar. Ontbreekt de
    // meting, dan blijft het null en toont de band geen strook.
    onPitRoad: typeof v3?.track?.onPitRoad === "boolean" ? v3.track.onPitRoad : null,
    requiredRepairSeconds: firstNumber(v3?.pitService?.requiredRepairSeconds),
    optionalRepairSeconds: firstNumber(v3?.pitService?.optionalRepairSeconds),
  };
}

function firstNumber(...waarden: Array<number | null | undefined>): number | null {
  for (const waarde of waarden) {
    if (typeof waarde === "number" && Number.isFinite(waarde)) return waarde;
  }
  return null;
}

/**
 * De server levert samples als rijen met een lap-nummer en een verbruik. De
 * motor wil alleen de getallen, en alleen de bruikbare: een rij zonder waarde
 * of met nul is geen meting maar een gat.
 */
export function fuelPerLapFromSamples(
  rows: Array<{ used: number | null }> | null | undefined,
): number[] {
  if (!rows) return [];
  return rows
    .map((rij) => rij.used)
    .filter((waarde): waarde is number => typeof waarde === "number" && Number.isFinite(waarde) && waarde > 0);
}