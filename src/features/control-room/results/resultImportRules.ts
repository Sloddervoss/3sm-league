import { isSupportedCommunitySupportRace } from "@/features/community-support/raceEligibility";
import { normalizeHostedHours, normalizeUsdEurRate } from "@/features/community-support/raceHostingPricing";
import type { SupportRaceCostDraft } from "@/features/community-support/store";
import { isDisqualifiedResult } from "@/lib/importHelpers";
import type { CarLockData, LockedCarMismatch, ResultImportMode, ResultImportParticipant, ResultImportRace } from "./ResultImportWorkspace";

const normalizedCar = (car: string) => car.trim().replace(/\s+/g, " ").toLocaleLowerCase();

export function buildResultImportHostingCostDraft(
  race: ResultImportRace,
  hostedHours: number,
  discountApplied: boolean,
  exchangeRateUsdEur: number,
): SupportRaceCostDraft | null {
  const normalizedHours = normalizeHostedHours(hostedHours);
  const normalizedRate = normalizeUsdEurRate(exchangeRateUsdEur);
  const raceScope = race.league_id ? "season" : "standalone";
  if (normalizedHours === null || !isSupportedCommunitySupportRace({
    raceScope,
    leagueId: race.league_id,
    leagueName: race.leagues?.name,
    raceName: race.name,
    raceFormat: race.race_type,
  }) || normalizedRate === null) return null;

  return {
    raceId: race.id,
    raceScope,
    ...(race.league_id ? { leagueId: race.league_id } : {}),
    ...(race.leagues?.name ? { leagueName: race.leagues.name } : {}),
    ...(race.leagues?.season ? { season: race.leagues.season } : {}),
    raceName: race.name,
    track: race.track,
    date: race.race_date.slice(0, 10),
    ...(race.race_type ? { raceFormat: race.race_type } : {}),
    hostedHours: normalizedHours,
    discountApplied,
    exchangeRateUsdEur: normalizedRate,
    isPublic: true,
    note: "Vastgelegd tijdens resultatenimport",
  };
}

/**
 * Car policy is intentionally scoped to JSON imports of a league race. A whole-season
 * registration takes precedence; race-by-race entrants use only locked registrations
 * belonging to races in that exact league. Standalone races therefore never warn.
 */
export function findLockedCarMismatches({
  mode,
  leagueId,
  participants,
  carLocks,
}: {
  mode: ResultImportMode;
  leagueId: string | null | undefined;
  participants: ResultImportParticipant[];
  carLocks: CarLockData | undefined;
}): LockedCarMismatch[] {
  if (mode !== "json" || !leagueId || !carLocks) return [];
  const seasonByUser = new Map(carLocks.seasonRegistrations.map((registration) => [registration.user_id, registration]));
  const raceLockByUser = new Map(carLocks.raceRegistrations
    .filter((registration) => registration.car_locked && registration.car_choice)
    .map((registration) => [registration.user_id, registration]));

  return participants.flatMap((participant): LockedCarMismatch[] => {
    if (!participant.profile || !participant.row.car_name) return [];
    const seasonRegistration = seasonByUser.get(participant.profile.user_id);
    const lock = seasonRegistration?.car_locked ? seasonRegistration : !seasonRegistration ? raceLockByUser.get(participant.profile.user_id) : undefined;
    if (!lock?.car_choice || normalizedCar(lock.car_choice) === normalizedCar(participant.row.car_name)) return [];
    return [{
      userId: participant.profile.user_id,
      driver: participant.row.display_name,
      lockedCar: lock.car_choice,
      importedCar: participant.row.car_name,
    }];
  });
}

const lapMilliseconds = (lap: string) => {
  const match = lap.trim().match(/^(?:(\d+):)?(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;
  return ((Number(match[1] || 0) * 60 + Number(match[2])) * 1000) + Number((match[3] || "").padEnd(3, "0"));
};

/**
 * Bepaalt positie, snelste ronde en punten per coureur.
 *
 * Een coureur ligt uit de scoring als de admin hem aanvinkte (locked-car-DQ) óf als iRacing
 * zelf `reason_out: "Disqualified"` meegaf (incidentlimiet of zwarte vlag). Zo iemand krijgt
 * 0 punten en geen snelste-ronde-punt; zijn geklasseerde positie blijft staan zoals iRacing
 * hem gaf. Alleen bij een aangevinkte locked-car-DQ schuift de rest van de uitslag op.
 */
export function classifyImportParticipants(participants: ResultImportParticipant[], dqUserIds: string[], points: readonly number[]) {
  const dqUsers = new Set(dqUserIds);
  const ordered = [...participants].sort((a, b) => a.row.position - b.row.position);
  const isOutOfScoring = (participant: ResultImportParticipant) =>
    Boolean(participant.profile && dqUsers.has(participant.profile.user_id)) || isDisqualifiedResult(participant.row.reason_out);
  const dqHasFastestLap = ordered.some((participant) => isOutOfScoring(participant) && Boolean(participant.row.fastest_lap));
  const eligible = ordered.filter((participant) => !isOutOfScoring(participant));
  const promotedFastestUserId = dqHasFastestLap
    ? eligible.reduce<{ userId: string; lap: number } | null>((fastest, participant) => {
      const lap = lapMilliseconds(participant.row.best_lap);
      if (lap === null || !participant.profile || (fastest && fastest.lap <= lap)) return fastest;
      return { userId: participant.profile.user_id, lap };
    }, null)?.userId ?? null
    : null;
  let classifiedPosition = 0;
  return ordered.map((participant) => {
    const selectedDq = Boolean(participant.profile && dqUsers.has(participant.profile.user_id));
    const isDq = isOutOfScoring(participant);
    const position = selectedDq ? participant.row.position : ++classifiedPosition;
    const fastestLap = isDq ? false : dqHasFastestLap ? participant.profile?.user_id === promotedFastestUserId : Boolean(participant.row.fastest_lap);
    return { ...participant, isDq, position, fastestLap, points: isDq ? 0 : (points[position - 1] ?? 0) + (fastestLap ? 1 : 0) };
  });
}
