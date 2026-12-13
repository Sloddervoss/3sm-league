/** Offline only. Input is a single authoritative, as-of revision stream; never team fuel_samples. */
import {estimateFuelPerLap} from "../strategy/fuelModel";
import {FUEL_FORECAST_LAP_OFFSET,qualifyFuelRevision,labelFuelForecast,
 type VisibleFuelRevision, type QualifiedFuelObservation, type ProspectiveFuelForecast} from "./fuelEvidence";

/** Pinned identity of the pre-phase-2 engine (the c170943e advise() fuel path). Never caller-supplied. */
export const OLD_ENGINE_VERSION = "c170943e";
export const REPLAY_CANDIDATE_VERSION = "qualified-series-v2";

const MIN_SERIES = 3;
const MAX_SERIES = 20;
const PLAUSIBLE_MIN = 0.2;
const PLAUSIBLE_MAX = 15;
const DURATION_LOW = 0.8;
const DURATION_HIGH = 1.25;

/**
 * The case being replayed. Identity is explicit because the stream may contain
 * several owners, devices or cases; a foreign row is filtered, never fatal.
 * There is deliberately no baseline number or version here: the baseline is
 * the pinned old engine computed on this same case.
 */
export interface FuelReplayCase {
  id: string;
  asOf: number;
  sourceLap: number;
  owner: string;
  device: string;
  policyVersion: number;
  /** Serialized [owner, device, driver, car, track, layout], as fuelEvidence builds it. */
  context: string;
  /** Serialized [sessionUniqueId, sessionNumber], as fuelEvidence builds it. */
  session: string;
  /** Optional conservative upper that the old engine had pinned at the cutoff. */
  learnedUpper?: number;
}

export type FuelReplayRefusal =
  | "invalid-case" | "conflicting-revision" | "missing-source-lap" | "gap-in-series"
  | "insufficient-series" | "duration-outlier" | "baseline-unavailable"
  | "no-forecast" | "target-not-qualified" | "target-used-as-input"
  | "not-pairable" | "duplicate-attempt";

interface ReplayCaseKey { id: string; context: string; session: string }

export interface IssuedFuelReplay {
  status: "issued";
  case: ReplayCaseKey;
  forecast: ProspectiveFuelForecast;
  baselineVersion: string;
  candidateVersion: string;
  /** Old engine value: its own sample pool, real prior selection and optional upper. */
  baseline: number;
  /** Phase 2 value: only the proven, contiguous, single-case series. */
  candidate: number;
  /** Frozen old-engine input, kept for audit. */
  baselineInput: ReadonlyArray<number>;
  typical: number;
  revisions: ReadonlyArray<string>;
}
export interface RefusedFuelReplay {
  status: "refused";
  case: ReplayCaseKey;
  reason: FuelReplayRefusal;
}
export type FuelReplayFreeze = IssuedFuelReplay | RefusedFuelReplay;

export interface PairedFuelReplay {
  status: "paired";
  context: string;
  session: string;
  version: string;
  id: string;
  revision: string;
  candidateError: number;
  baselineError: number;
}
export interface RefusedFuelReplayAttempt {
  status: "refused";
  context: string;
  session: string;
  version: string;
  id: string;
  revision?: string;
  reason: FuelReplayRefusal;
}
export type FuelReplayAttempt = PairedFuelReplay | RefusedFuelReplayAttempt;

export interface FuelReplayGroup {
  context: string;
  session: string;
  version: string;
  attempts: number;
  paired: number;
  refused: number;
  coverage: number | null;
  candidateMae: number | null;
  baselineMae: number | null;
  candidateUnder: number | null;
  baselineUnder: number | null;
  refusals: Record<string, number>;
}
export interface FuelReplayReport {
  version: string;
  groups: ReadonlyArray<FuelReplayGroup>;
  totals: { attempts: number; paired: number; refused: number };
  attempts: number;
  paired: number;
  refused: number;
  coverage: number | null;
  /** Only filled for a single group; pooling different sessions is not a headline number. */
  candidateMae: number | null;
  baselineMae: number | null;
  candidateUnder: number | null;
  baselineUnder: number | null;
  refusals: Record<string, number>;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const plausible = (v: unknown): v is number => finite(v) && v >= PLAUSIBLE_MIN && v <= PLAUSIBLE_MAX;
const clean = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 240 && v.trim() === v;
const uuid = (v: unknown): v is string => typeof v === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const sameMeasurement = (a: QualifiedFuelObservation, b: QualifiedFuelObservation) =>
  a.startedAt === b.startedAt && a.endedAt === b.endedAt && a.usedLitres === b.usedLitres;

function caseKey(id: unknown, context: unknown, session: unknown): ReplayCaseKey {
  return { id: typeof id === "string" ? id : "", context: typeof context === "string" ? context : "",
    session: typeof session === "string" ? session : "" };
}
function refusedCase(c: ReplayCaseKey, reason: FuelReplayRefusal): RefusedFuelReplay {
  return Object.freeze({ status: "refused", case: c, reason });
}
function validCase(c: FuelReplayCase | null | undefined): c is FuelReplayCase {
  return !!c && finite(c.asOf) && Number.isSafeInteger(c.sourceLap) && c.sourceLap >= MIN_SERIES
    && uuid(c.id) && clean(c.owner) && clean(c.device) && Number.isSafeInteger(c.policyVersion)
    && c.policyVersion >= 1 && clean(c.context) && clean(c.session)
    && (c.learnedUpper === undefined || plausible(c.learnedUpper));
}

/**
 * Old engine at c170943e on the same case. Its real sample pool is team-wide,
 * so a driver handover still contributes earlier laps. The prior rule is the
 * c170943e one: a plausible connector value, otherwise a recent team value.
 * The revision envelope carries neither, and inventing one would be a free
 * baseline; with at least three proven samples the estimator uses measurement
 * anyway. `learnedUpper` mirrors advise()'s conservative max, nothing else.
 */
function oldEngineValue(samples: number[], learnedUpper?: number): number | null {
  const estimate = estimateFuelPerLap(samples, null);
  let value: number | null = estimate.source === "measured" && plausible(estimate.perLap)
    ? estimate.perLap : null;
  if (learnedUpper !== undefined) value = Math.max(value ?? 0, learnedUpper);
  return plausible(value) ? value : null;
}

export function freezeFuelReplay(rows: ReadonlyArray<VisibleFuelRevision>, issue: FuelReplayCase): FuelReplayFreeze {
  const key = caseKey(issue?.id, issue?.context, issue?.session);
  if (!validCase(issue)) return refusedCase(key, "invalid-case");
  const c = issue;

  const stream = rows.filter(row => finite(row.knownAt) && row.knownAt <= c.asOf
    && row.owner === c.owner && row.device === c.device && row.policyVersion === c.policyVersion)
    .sort((a, b) => a.knownAt - b.knownAt || a.id.localeCompare(b.id));

  const measured: QualifiedFuelObservation[] = [];
  const revisionLap = new Map<string, number>();
  for (const row of stream) {
    // A superseded revision is not evidence as of this cutoff; a future one is never read.
    if (row.superseded) continue;
    const q = qualifyFuelRevision(row);
    if (!q) continue;
    // Future laps (N+1 and beyond) exist but may never enter the frozen inputs.
    if (q.lap > c.sourceLap) continue;
    const seen = revisionLap.get(q.revision);
    if (seen !== undefined && seen !== q.lap) return refusedCase(key, "conflicting-revision");
    revisionLap.set(q.revision, q.lap);
    measured.push(q);
  }

  // Candidate: only laps proven for this exact case, contiguous in lap and time.
  const candidateLaps = new Map<number, QualifiedFuelObservation>();
  for (const q of measured) {
    if (q.context !== c.context || q.session !== c.session) continue;
    const prior = candidateLaps.get(q.lap);
    if (prior) {
      if (!sameMeasurement(prior, q)) return refusedCase(key, "conflicting-revision");
      continue;
    }
    candidateLaps.set(q.lap, q);
  }
  const series = [...candidateLaps.values()].sort((a, b) => a.lap - b.lap);
  if (series.length === 0 || series.at(-1)!.lap !== c.sourceLap) return refusedCase(key, "missing-source-lap");
  if (series.length < MIN_SERIES) return refusedCase(key, "insufficient-series");
  const window = series.slice(-MAX_SERIES);
  for (const [i, q] of window.entries()) {
    if (i === 0) continue;
    const prev = window[i - 1];
    if (q.lap !== prev.lap + 1 || q.startedAt !== prev.endedAt) return refusedCase(key, "gap-in-series");
  }
  const elapsed = window.map(q => q.endedAt - q.startedAt).sort((a, b) => a - b);
  const typical = elapsed[Math.floor(elapsed.length / 2)];
  if (window.some(q => q.endedAt - q.startedAt < typical * DURATION_LOW
    || q.endedAt - q.startedAt > typical * DURATION_HIGH)) return refusedCase(key, "duration-outlier");

  const candidateSamples = window.map(q => q.usedLitres);
  const candidateEstimate = estimateFuelPerLap(candidateSamples, null);
  if (candidateEstimate.source !== "measured" || !plausible(candidateEstimate.perLap)
    || candidateEstimate.samples < MIN_SERIES) return refusedCase(key, "insufficient-series");

  // Baseline: the old engine's own selection on the same case. It pools the
  // team's laps regardless of driver/session and, like the old adapter, drops a
  // lap number that was delivered with contradictory measurements.
  const baselineLaps = new Map<number, QualifiedFuelObservation | null>();
  for (const q of measured) {
    if (baselineLaps.has(q.lap)) {
      const prior = baselineLaps.get(q.lap);
      if (prior && !sameMeasurement(prior, q)) baselineLaps.set(q.lap, null);
      continue;
    }
    baselineLaps.set(q.lap, q);
  }
  const baselineSamples = [...baselineLaps.values()].filter((q): q is QualifiedFuelObservation => q !== null)
    .sort((a, b) => b.lap - a.lap).slice(0, MAX_SERIES).map(q => q.usedLitres);
  const baseline = oldEngineValue(baselineSamples, c.learnedUpper);
  if (baseline == null) return refusedCase(key, "baseline-unavailable");

  const last = window.at(-1)!;
  const forecast: ProspectiveFuelForecast = {
    id: c.id, owner: last.owner, device: last.device, policyVersion: last.policyVersion,
    context: last.context, session: last.session, sessionStartedAt: window[0].startedAt,
    targetLap: c.sourceLap + FUEL_FORECAST_LAP_OFFSET, knownAt: c.asOf,
    previousLitres: last.usedLitres, baselineSamples: Object.freeze([...candidateSamples]) as number[],
  };
  return Object.freeze({
    status: "issued" as const, case: Object.freeze({ ...key }), forecast: Object.freeze(forecast),
    baselineVersion: OLD_ENGINE_VERSION, candidateVersion: REPLAY_CANDIDATE_VERSION,
    baseline, candidate: candidateEstimate.perLap!, baselineInput: Object.freeze([...baselineSamples]),
    typical, revisions: Object.freeze(window.map(q => q.revision)),
  });
}

export function scoreFuelReplay(issued: FuelReplayFreeze, target: VisibleFuelRevision): FuelReplayAttempt {
  const base = { context: issued.case.context, session: issued.case.session, version: OLD_ENGINE_VERSION,
    id: issued.case.id };
  if (issued.status !== "issued") return { ...base, status: "refused", reason: "no-forecast" };
  const label = qualifyFuelRevision(target);
  if (!label) return { ...base, status: "refused", reason: "target-not-qualified" };
  if (issued.revisions.includes(label.revision)) return { ...base, status: "refused", reason: "target-used-as-input" };
  // Exact future lap, identical case and a forecast strictly before that lap started.
  if (!labelFuelForecast(issued.forecast, label)) return { ...base, status: "refused", reason: "not-pairable" };
  const duration = label.endedAt - label.startedAt;
  if (duration < issued.typical * DURATION_LOW || duration > issued.typical * DURATION_HIGH) {
    return { ...base, status: "refused", reason: "duration-outlier", revision: label.revision };
  }
  return { ...base, status: "paired", revision: label.revision,
    candidateError: label.usedLitres - issued.candidate, baselineError: label.usedLitres - issued.baseline };
}

/** A refusal at freeze time is also an attempted case, so it is reported, never hidden. */
export type ReportableAttempt = FuelReplayAttempt | RefusedFuelReplay;
const isFreezeRefusal = (attempt: ReportableAttempt): attempt is RefusedFuelReplay => "case" in attempt;

export function reportFuelReplay(input: ReadonlyArray<ReportableAttempt>): FuelReplayReport {
  const attempts: FuelReplayAttempt[] = input.map(attempt => isFreezeRefusal(attempt)
    ? { status: "refused", ...attempt.case, version: OLD_ENGINE_VERSION, reason: attempt.reason }
    : attempt);
  const groups = new Map<string, { context: string; session: string; entries: FuelReplayAttempt[] }>();
  for (const attempt of attempts) {
    const key = `${attempt.context}\u0000${attempt.session}`;
    const group = groups.get(key) ?? { context: attempt.context, session: attempt.session, entries: [] };
    group.entries.push(attempt);
    groups.set(key, group);
  }
  const out: FuelReplayGroup[] = [];
  const refusalTotals: Record<string, number> = {};
  let totalAttempts = 0, totalPaired = 0;
  for (const group of groups.values()) {
    const pairedAttempts: PairedFuelReplay[] = [];
    const seenIds = new Set<string>(), seenRevisions = new Set<string>();
    const refusals: Record<string, number> = {};
    const refuse = (reason: string) => { refusals[reason] = (refusals[reason] ?? 0) + 1;
      refusalTotals[reason] = (refusalTotals[reason] ?? 0) + 1; };
    for (const attempt of group.entries) {
      if (attempt.status === "refused") { refuse(attempt.reason); continue; }
      // A double poll is not a second independent measurement.
      if (seenIds.has(attempt.id) || seenRevisions.has(attempt.revision)) { refuse("duplicate-attempt"); continue; }
      seenIds.add(attempt.id); seenRevisions.add(attempt.revision); pairedAttempts.push(attempt);
    }
    const n = group.entries.length, paired = pairedAttempts.length;
    const stats = (field: "candidateError" | "baselineError") => {
      const errors = pairedAttempts.map(p => p[field]);
      return { mae: paired ? errors.reduce((sum, x) => sum + Math.abs(x), 0) / paired : null,
        under: errors.filter(x => x > 0).length };
    };
    const candidate = stats("candidateError"), baseline = stats("baselineError");
    totalAttempts += n; totalPaired += paired;
    out.push({ context: group.context, session: group.session, version: OLD_ENGINE_VERSION,
      attempts: n, paired, refused: n - paired, coverage: n ? paired / n : null,
      candidateMae: candidate.mae, baselineMae: baseline.mae,
      candidateUnder: candidate.under, baselineUnder: baseline.under, refusals });
  }
  const single = out.length === 1 ? out[0] : null;
  return { version: OLD_ENGINE_VERSION, groups: out,
    totals: { attempts: totalAttempts, paired: totalPaired, refused: totalAttempts - totalPaired },
    attempts: totalAttempts, paired: totalPaired, refused: totalAttempts - totalPaired,
    coverage: totalAttempts ? totalPaired / totalAttempts : null,
    candidateMae: single ? single.candidateMae : null, baselineMae: single ? single.baselineMae : null,
    candidateUnder: single ? single.candidateUnder : null, baselineUnder: single ? single.baselineUnder : null,
    refusals: refusalTotals };
}
