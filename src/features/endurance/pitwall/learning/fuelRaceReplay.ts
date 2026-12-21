/** Personal shadow only. Inputs come from a trusted as-of worker snapshot, not
 * browser payloads. Revision ids identify immutable, qualified lineV1 facts.
 * UTC ms for availability/causality, interpolated sim ms for continuity only. */
import { estimateFuelPerLap } from "../strategy/fuelModel";
import { equalRaceMetrics, fitFuelCandidate, fuelMetrics, type FuelExample, type FuelPair } from "./fuelCandidate";
import { FUEL_FORECAST_LAP_OFFSET, labelFuelForecast, type ProspectiveFuelForecast, type QualifiedFuelObservation } from "./fuelEvidence";

export type FuelRegime = "free" | "traffic" | "caution" | "unknown";
export interface RaceFuelLap extends QualifiedFuelObservation {
  sessionType: "Race";
  /** Continuous stint; change on any interruption, pit, reset or driver change. */
  segment: string;
  sessionStartedAt: number;
  startMs: number;
  endMs: number;
  regime: FuelRegime;
}
export interface FuelRaceSnapshot {
  owner: string;
  device: string;
  context: string;
  policyVersion: number;
  allowed: boolean;
  /** Current policy/retention lower bound. Omit withdrawn, superseded or
   * conflicting revisions, including from earlier sessions, on EVERY read. */
  since: number;
  asOf: number;
  laps: readonly RaceFuelLap[];
}
export interface FuelRaceIssue {
  id: string;
  session: string;
  sourceLap: number;
  sourceRevision: string;
}
export interface FuelRaceFeatures {
  forecast: ProspectiveFuelForecast;
  segment: string;
  regime: FuelRegime;
  revisions: readonly string[];
  baseline: number;
}
export interface ClosedFuelRace {
  session: string;
  /** Server confirmation time, NOT inferred from the last lap. */
  closedAt: number;
  features: readonly FuelRaceFeatures[];
}

const validKey = (s: string) => typeof s === "string" && !!s.trim() && s.trim() === s;
const uuid = (s: string) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(s);
const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
const plausible = (n: number) => Number.isFinite(n) && n >= 0.2 && n <= 15;
const regimes: FuelRegime[] = ["free", "traffic", "caution", "unknown"];

/** Filter by visibility before inspecting any measurements. A duplicate lap
 * or reused revision is ambiguous, not an opportunity to pick the best one. */
function index(snapshot: FuelRaceSnapshot, issue?: FuelRaceIssue) {
  const { owner, device, context, policyVersion, since, asOf } = snapshot;
  if (snapshot.allowed !== true || ![owner, device, context].every(validKey)
    || !time(policyVersion) || !policyVersion || !time(since) || !time(asOf) || since > asOf) return null;
  const revisions = new Map<string, RaceFuelLap>();
  const sessions = new Map<string, Map<number, RaceFuelLap>>();
  const starts = new Map<string, number>();
  let identity: string | undefined;
  for (const q of snapshot.laps) {
    if (!time(q.knownAt) || q.knownAt > asOf || q.owner !== owner || q.device !== device
      || q.context !== context || q.policyVersion !== policyVersion || q.sessionType !== "Race"
      || q.startedAt < since) continue;
    // Completion of N+1 already rules out a prospective N+2 issuance.
    if (issue && q.session === issue.session && q.lap > issue.sourceLap) return null;
    const scope = q.scope;
    if (!scope || ![scope.driver, scope.car, scope.layout].every(validKey) || !time(scope.track)) return null;
    const key = JSON.stringify([scope.driver, scope.car, scope.track, scope.layout]);
    if (identity !== undefined && key !== identity) return null;
    identity = key;
    if (![q.session, q.segment, q.revision].every(validKey) || !regimes.includes(q.regime)
      || ![q.sessionStartedAt, q.startedAt, q.endedAt, q.startMs, q.endMs, q.lap].every(time)
      || q.lap < 1 || q.sessionStartedAt > q.startedAt || q.startedAt >= q.endedAt || q.endedAt > q.knownAt
      || q.endMs - q.startMs < 1000 || q.endMs - q.startMs > 1800000 || !plausible(q.usedLitres)) return null;
    const laps = sessions.get(q.session) ?? new Map<number, RaceFuelLap>();
    if (laps.has(q.lap) || revisions.has(q.revision)
      || (starts.has(q.session) && starts.get(q.session) !== q.sessionStartedAt)) return null;
    starts.set(q.session, q.sessionStartedAt);
    laps.set(q.lap, q);
    sessions.set(q.session, laps);
    revisions.set(q.revision, q);
  }
  return { revisions, sessions };
}
type Index = NonNullable<ReturnType<typeof index>>;

/** Also commit this snapshot during cold start; later it can supply a training
 * example, never a retrospectively manufactured model prediction. */
export function freezeFuelFeatures(snapshot: FuelRaceSnapshot, issue: FuelRaceIssue): FuelRaceFeatures | null {
  return freezeFeatures(index(snapshot, issue), snapshot.asOf, issue);
}

function freezeFeatures(db: Index | null, asOf: number, issue: FuelRaceIssue): FuelRaceFeatures | null {
  const laps = db?.sessions.get(issue.session);
  const source = laps?.get(issue.sourceLap);
  if (!laps || !source || source.revision !== issue.sourceRevision || !uuid(issue.id)) return null;
  const window = [source];
  while (window.length < 20) {
    const first = window[0];
    const prev = laps.get(first.lap - 1);
    if (!prev || prev.segment !== first.segment) break;
    if (prev.endMs !== first.startMs || prev.endedAt > first.startedAt) return null;
    window.unshift(prev);
  }
  const samples = window.map(q => q.usedLitres);
  const baseline = estimateFuelPerLap(samples).perLap;
  if (baseline == null) return null;
  Object.freeze(samples);
  const forecast = Object.freeze({ id: issue.id, owner: source.owner, device: source.device,
    policyVersion: source.policyVersion, context: source.context, session: source.session,
    sessionStartedAt: source.sessionStartedAt, knownAt: asOf,
    targetLap: source.lap + FUEL_FORECAST_LAP_OFFSET, previousLitres: source.usedLitres, baselineSamples: samples });
  return Object.freeze({ forecast, segment: source.segment, regime: source.regime, baseline,
    revisions: Object.freeze(window.map(q => q.revision)) });
}

/** Recheck pinned identities after storage or policy changes. Do not rebuild a
 * history window from today's latest values or newly arrived earlier laps. */
function pair(db: Index, features: FuelRaceFeatures) {
  const { forecast: f, revisions, baseline, segment, regime } = features;
  const laps = db.sessions.get(f.session);
  const target = laps?.get(f.targetLap);
  const intervening = laps?.get(f.targetLap - 1);
  if (!laps || !target || target.segment !== segment || target.sessionStartedAt !== f.sessionStartedAt
    || (intervening && (intervening.segment !== segment || intervening.endMs !== target.startMs))
    || !time(f.knownAt) || revisions.length !== f.baselineSamples.length || revisions.length < 3 || revisions.length > 20
    || baseline !== estimateFuelPerLap(f.baselineSamples).perLap) return null;
  let previous: RaceFuelLap | undefined;
  for (const [i, revision] of revisions.entries()) {
    const q = laps.get(f.targetLap - FUEL_FORECAST_LAP_OFFSET - revisions.length + 1 + i);
    if (!q || q.revision !== revision || q.knownAt > f.knownAt || q.segment !== segment
      || q.usedLitres !== f.baselineSamples[i] || (previous && (previous.endMs !== q.startMs || previous.endedAt > q.startedAt))) return null;
    previous = q;
  }
  if (!previous || previous.regime !== regime || previous.usedLitres !== f.previousLitres
    || target.startMs <= previous.endMs || (intervening && previous.endMs !== intervening.startMs)) return null;
  const example = labelFuelForecast(f, target);
  return example ? { example, target, intervening } : null;
}

export const SHADOW_FUEL_VERSION = "line-v1-fitted-n2-est-v1";
export function freezeFuelRace(snapshot: FuelRaceSnapshot, issue: FuelRaceIssue, history: readonly ClosedFuelRace[]) {
  const db = index(snapshot, issue);
  const features = freezeFeatures(db, snapshot.asOf, issue);
  if (!db || !features) return { status: "refused", reason: "inputs-unavailable", issue } as const;
  const examples: FuelExample[] = [];
  const manifest = new Set<string>();
  let continuityThrough = 0;
  const sessions = new Set<string>();
  const targets = new Set<string>();
  let closed = -1;
  for (const race of history.filter(r => time(r.closedAt) && r.closedAt < features.forecast.sessionStartedAt
    && r.session !== issue.session).sort((a, b) => a.closedAt - b.closedAt)) {
    if (sessions.has(race.session)) return { status: "refused", reason: "duplicate-race", issue, features } as const;
    sessions.add(race.session);
    for (const input of race.features) {
      if (input.forecast.session !== race.session || input.regime !== features.regime) continue;
      const p = pair(db, input);
      if (!p || p.target.knownAt > race.closedAt || (p.intervening && p.intervening.knownAt > race.closedAt)) continue;
      if (p.example.sessionStartedAt <= closed || targets.has(p.target.revision) || p.example.id === issue.id) {
        return { status: "refused", reason: "ambiguous-history", issue, features } as const;
      }
      targets.add(p.target.revision);
      examples.push(p.example);
      for (const revision of input.revisions) manifest.add(revision);
      if (p.intervening) {
        manifest.add(p.intervening.revision);
        continuityThrough = Math.max(continuityThrough, p.intervening.knownAt);
      }
      manifest.add(p.target.revision);
    }
    closed = race.closedAt;
  }
  const fit = fitFuelCandidate(examples, features.forecast.sessionStartedAt);
  if (!fit) return { status: "refused", reason: "no-fit", issue, features } as const;
  const prediction = features.forecast.previousLitres * fit.ratio;
  if (!plausible(prediction)) return { status: "refused", reason: "invalid-prediction", issue, features } as const;
  // Deliberately not a save_model payload. Evaluate even failed/zero-width fits in shadow.
  return Object.freeze({ status: "issued" as const, version: SHADOW_FUEL_VERSION, features,
    model: Object.freeze({ policy: fit.policyVersion, feature: fit.featureVersion, trainedThrough: Math.max(fit.trainedThrough, continuityThrough),
      ratio: fit.ratio, radius: fit.radius, exampleIds: Object.freeze(fit.exampleIds),
      revisions: Object.freeze([...manifest].sort()) }),
    prediction, lower: prediction - fit.radius, upper: prediction + fit.radius });
}
export type FuelRaceFreeze = ReturnType<typeof freezeFuelRace>;

/** Score the saved issuance before appending the label to any future history. */
export function scoreFuelRace(frozen: FuelRaceFreeze, snapshot: FuelRaceSnapshot) {
  const scope = JSON.stringify([snapshot.owner, snapshot.device, snapshot.context, snapshot.policyVersion]);
  if (frozen.status === "refused") return { status: "refused", reason: frozen.reason,
    scope, session: frozen.issue.session, id: frozen.issue.id, regime: frozen.features?.regime ?? null } as const;
  const { features, model, prediction } = frozen;
  const { forecast: f, regime, baseline } = features;
  const key = { scope, session: f.session, id: f.id, regime };
  const db = index(snapshot);
  if (!db || frozen.version !== SHADOW_FUEL_VERSION || model.trainedThrough >= f.sessionStartedAt
    || !model.revisions.length || model.revisions.some(r => {
      const input = db.revisions.get(r);
      return !input || input.session === f.session || input.knownAt > model.trainedThrough;
    }) || prediction !== f.previousLitres * model.ratio
    || frozen.lower !== prediction - model.radius || frozen.upper !== prediction + model.radius) {
    return { ...key, status: "refused", reason: "invalidated" } as const;
  }
  const result = pair(db, features);
  if (!result) return { ...key, status: "refused", reason: "not-pairable" } as const;
  const { target } = result;
  return { ...key, status: "paired", revision: target.revision, targetLap: target.lap,
    actual: target.usedLitres, baseline, prediction, radius: model.radius } as const;
}
export type FuelRaceAttempt = ReturnType<typeof scoreFuelRace>;

/** One owner/context/policy per report. Unknown metrics stay null, and the
 * number of represented races accompanies every equal-race summary. */
export function reportFuelRaces(attempts: readonly FuelRaceAttempt[]) {
  if (attempts.some(a => a.scope !== attempts[0].scope)) throw new Error("mixed-fuel-scope");
  // Resolve collisions globally, before partitioning by regime. No revision
  // ordering is available here, so neither of two conflicting scores wins.
  const signatures = new Map<string, { id: string; signature: string }>();
  const ambiguous = new Set<string>();
  for (const a of attempts) {
    if (a.status !== "paired") continue;
    const signature = JSON.stringify([a.id, a.session, a.targetLap, a.revision, a.regime,
      a.actual, a.baseline, a.prediction, a.radius]);
    for (const key of [`id:${a.id}`, `lap:${JSON.stringify([a.session, a.targetLap])}`, `revision:${a.revision}`]) {
      const previous = signatures.get(key);
      if (previous && previous.signature !== signature) {
        ambiguous.add(previous.id);
        ambiguous.add(a.id);
      }
      signatures.set(key, { id: a.id, signature });
    }
  }
  const ordered = [...attempts].sort((a, b) => a.session.localeCompare(b.session) || a.id.localeCompare(b.id));
  function summarize(input: readonly FuelRaceAttempt[]) {
    const groups = new Map<string, { pairs: FuelPair[]; attempts: number; refusals: Record<string, number> }>();
    const ids = new Set<string>();
    for (const a of input) {
      const group = groups.get(a.session) ?? { pairs: [], attempts: 0, refusals: {} };
      groups.set(a.session, group);
      group.attempts++;
      const conflict = ambiguous.has(a.id);
      if (a.status === "refused" || conflict || ids.has(a.id)) {
        const reason = a.status === "refused" ? a.reason : conflict ? "ambiguous" : "duplicate";
        group.refusals[reason] = (group.refusals[reason] ?? 0) + 1;
        continue;
      }
      ids.add(a.id);
      group.pairs.push(a);
    }
    const races = [...groups].map(([session, g]) => ({ session, attempts: g.attempts, paired: g.pairs.length,
      refusals: g.refusals, metrics: fuelMetrics(g.pairs) }));
    const measured = races.flatMap(r => r.metrics ? [r.metrics] : []);
    return { races, attempts: input.length, paired: ids.size, scoredRaces: measured.length,
      equalRace: equalRaceMetrics(measured) };
  }
  return { version: SHADOW_FUEL_VERSION, ...summarize(ordered),
    byIssueRegime: regimes.map(regime => ({ regime, ...summarize(ordered.filter(a => a.regime === regime)) })) };
}
