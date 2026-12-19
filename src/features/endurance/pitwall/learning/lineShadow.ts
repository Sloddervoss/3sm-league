import {
  type ClosedFuelRace,
  freezeFuelRace,
  type FuelRaceAttempt,
  type FuelRaceFeatures,
  type FuelRaceFreeze,
  type FuelRaceSnapshot,
  type RaceFuelLap,
  reportFuelRaces,
  scoreFuelRace,
} from "./fuelRaceReplay";

/** Only the private worker reads these; SQL pins scope, policy and current revisions. */
export interface LineLap extends Omit<RaceFuelLap, "usedLitres" | "sessionType"> {
  sessionType: "Race" | "Practice" | "Offline Testing";
  // Exact UTC sample timestamps; startedAt/endedAt are conservative lower bounds in ms.
  startedUs: number;
  endedUs: number;
  startGapMs: number;
  endGapMs: number;
  startMl?: number;
  endMl?: number;
  coastMs?: number;
  closedAt?: number;
  frozen?: FuelRaceFreeze;
  confirmedAt?: number;
  attempt?: FuelRaceAttempt;
}
export interface LineWindow {
  source: string;
  asOf: number;
  since: number;
  laps: LineLap[];
  token: string;
}
const adjacent = (a: LineLap, b: LineLap) =>
  a.lap + 1 === b.lap && a.segment === b.segment &&
  a.endMs === b.startMs && a.endGapMs === b.startGapMs &&
  a.endedUs === b.startedUs && a.endedAt === b.startedAt;
const tank = (q: LineLap) => q.startMl !== undefined && q.endMl !== undefined;

/** Segments also break on regime changes for feature extraction, but not when
 * scoring a later target: a change after issue must not hide a prediction error. */
export function processLineWindow(w: LineWindow) {
  const s = w.laps.find((q) => q.revision === w.source);
  if (
    !s || w.laps.some((q) =>
      q.owner !== s.owner || q.device !== s.device || q.context !== s.context ||
      q.policyVersion !== s.policyVersion || q.sessionType !== s.sessionType || q.startedAt < w.since ||
      q.knownAt > w.asOf || q.knownAt < q.endedAt ||
      ![q.startGapMs, q.endGapMs].every((n) => Number.isInteger(n) && n >= 1 && n <= 250) ||
      !Number.isSafeInteger(q.startedUs) || !Number.isSafeInteger(q.endedUs) ||
      Math.floor(q.startedUs / 1000) - 250 !== q.startedAt || Math.floor(q.endedUs / 1000) - 250 !== q.endedAt
    )
  ) throw new Error("invalid_line_scope");
  const sessions = new Map<string, Map<number, LineLap>>();
  for (const q of w.laps) {
    const group = sessions.get(q.session) ?? new Map<number, LineLap>();
    if (group.has(q.lap)) throw new Error("ambiguous_line_lap");
    group.set(q.lap, q);
    sessions.set(q.session, group);
  }
  const current = sessions.get(s.session)!;
  const recent = [s];
  while (recent.length < 20) {
    const prev = current.get(recent[0].lap - 1);
    if (!prev || prev.regime !== s.regime || !adjacent(prev, recent[0])) break;
    recent.unshift(prev);
  }
  const times = recent.map((q) => q.endMs - q.startMs).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const pace = times.length < 3 ? null : {
    seconds: (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2000,
    revisions: recent.map((q) => q.revision),
    regime: s.regime,
    targetLap: s.lap + 2,
  };
  if (s.sessionType !== "Race") return { pace };
  const laps: RaceFuelLap[] = w.laps.filter(tank).map((q) => ({
    ...q,
    sessionType: "Race",
    usedLitres: (q.startMl! - q.endMl!) / 1000,
  }));
  const snapshot: FuelRaceSnapshot = {
    owner: s.owner,
    device: s.device,
    context: s.context,
    policyVersion: s.policyVersion,
    allowed: true,
    since: w.since,
    asOf: w.asOf,
    laps,
  };

  // Require the intervening lap too, even though the generic replay can use
  // sparse fixtures. confirmedAt witnesses visibility in a subsequent transaction.
  const continuous = (q: LineLap, f: FuelRaceFeatures, training: boolean) => {
    const group = sessions.get(q.session)!;
    const target = group.get(q.lap + 2), next = group.get(q.lap + 1);
    if (
      !target || !next || !tank(target) || !tank(next) || !q.confirmedAt ||
      q.confirmedAt + 1 >= Math.min(next.endedAt, target.startedAt) || q.confirmedAt >= next.knownAt ||
      q.confirmedAt < f.forecast.knownAt || f.forecast.targetLap !== target.lap
    ) return false;
    let last: LineLap | undefined;
    for (let i = 0; i < f.revisions.length + 2; ++i) {
      const sample = group.get(q.lap + 1 - f.revisions.length + i);
      if (
        !sample || !tank(sample) || (training && sample.regime !== s.regime) ||
        (last && (!adjacent(last, sample) || last.endMl !== sample.startMl))
      ) return false;
      last = sample;
    }
    return true;
  };
  const prior = current.get(s.lap - 2);
  let attempt: FuelRaceAttempt | undefined;
  if (prior?.frozen) {
    const result = scoreFuelRace(prior.frozen, snapshot);
    attempt = result.status === "paired" && (!prior.frozen.features || !continuous(prior, prior.frozen.features, false))
      ? {
        scope: result.scope,
        session: result.session,
        regime: result.regime,
        id: result.id,
        status: "refused",
        reason: "not-pairable",
      }
      : result;
  }
  const attempts = w.laps.flatMap((q) => q.attempt ? [q.attempt] : []);
  if (attempt) attempts.push(attempt);
  const report = reportFuelRaces(attempts);
  const summary = {
    attempts: report.attempts,
    paired: report.paired,
    scoredRaces: report.scoredRaces,
    equalRace: report.equalRace,
    byIssueRegime: report.byIssueRegime.map(({ regime, attempts, paired, equalRace }) => ({
      regime,
      attempts,
      paired,
      equalRace,
    })),
  };
  if (!tank(s)) return { pace, attempt, summary };
  const issue = { id: s.revision, session: s.session, sourceLap: s.lap, sourceRevision: s.revision };
  // Check before the fuel/series filters can hide a completed lap (even without tank evidence).
  if ([...current.keys()].some((lap) => lap > s.lap)) {
    const frozen: FuelRaceFreeze = { status: "refused", reason: "inputs-unavailable", issue };
    return { pace, attempt, summary, frozen };
  }

  const history: ClosedFuelRace[] = [];
  for (const [session, group] of sessions) {
    if (session === s.session) continue;
    const rows = [...group.values()], closedAt = rows[0].closedAt;
    if (
      !closedAt || closedAt >= s.sessionStartedAt || rows.some((q) => q.closedAt !== closedAt || q.knownAt > closedAt)
    ) continue;
    const features = rows.flatMap((q) =>
      q.frozen?.features && continuous(q, q.frozen.features, true) ? [q.frozen.features] : []
    );
    if (features.length) history.push({ session, closedAt, features });
  }
  history.sort((a, b) => b.closedAt - a.closedAt);
  let count = 0;
  const selected: ClosedFuelRace[] = [];
  for (const race of history) {
    if (count + race.features.length > 1000) break;
    count += race.features.length;
    selected.push(race);
  }
  const series = [s];
  for (const prev of recent.slice(0, -1).reverse()) {
    if (!tank(prev) || prev.endMl !== series[0].startMl) break;
    series.unshift(prev);
  }
  const allowed = new Set(series.map((q) => q.revision));
  const frozen = freezeFuelRace(
    {
      ...snapshot,
      laps: laps.filter((q) => q.session !== s.session || allowed.has(q.revision)),
    },
    issue,
    selected,
  );
  return { pace, attempt, summary, frozen };
}
