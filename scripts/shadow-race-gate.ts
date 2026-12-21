#!/usr/bin/env -S deno run --cached-only --no-lock --no-config --deny-net --unstable-sloppy-imports
/** F6-SG1. --demo or --stdin (one JSON Replay, one personal cohort).
 * Supply current, authorized worker rows with saved outputs, not summary scores.
 * completed/started are independent contiguous race-log counts, NOT rows.length.
 * Use unique event clusters in chronological order. Diagnostics only: the worker
 * export alone cannot attest provenance, actual strategy snapshots or dry runs.
 * Exit 2 = withheld, 1 = invalid input. No filenames, identifiers or raw output.
 */
import { isDeepStrictEqual } from "node:util";
import { issue, race } from "./replay-fuel-races.ts";
import { type LineLap, processLineWindow } from "../src/features/endurance/pitwall/learning/lineShadow.ts";
import { estimateFuelPerLap, median } from "../src/features/endurance/pitwall/strategy/fuelModel.ts";
import { averageLapSecondsFromLaps } from "../src/features/endurance/pitwall/strategy/fuelToFinish.ts";

type Saved = LineLap & { pace?: ReturnType<typeof processLineWindow>["pace"] };
export interface Replay {
  history: Saved[];
  races: { event: string; session: string; completed: number; started: number; rows: Saved[] }[];
}
type Target = "fuel" | "pace";
type Pair = { actual: number; prediction: number; baseline: number; radius: number | null };
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
function measure(pairs: Pair[]) {
  const errors = pairs.map((p) => p.actual - p.prediction), ref = pairs.map((p) => p.actual - p.baseline);
  const short = (xs: number[]) => mean(xs.map((x) => Math.max(0, x)));
  const long = (xs: number[]) => mean(xs.map((x) => Math.max(0, -x)));
  const frequency = (xs: number[]) => mean(xs.map((x) => Number(x > 0)));
  const intervals = pairs.every((p) => p.radius !== null);
  const width = intervals ? mean(pairs.map((p) => 2 * p.radius!)) : null;
  return {
    mae: mean(errors.map(Math.abs)),
    baselineMae: mean(ref.map(Math.abs)),
    under: short(errors),
    baselineUnder: short(ref),
    over: long(errors),
    baselineOver: long(ref),
    underFrequency: frequency(errors),
    baselineUnderFrequency: frequency(ref),
    coverage: intervals ? mean(errors.map((x, i) => Number(Math.abs(x) <= pairs[i].radius!))) : null,
    width,
    relativeWidth: width === null ? null : width / median(pairs.map((p) => p.prediction))!,
    drift: Math.abs(median(pairs.map((p) => p.actual / p.prediction))! - 1),
  };
}
type Metrics = ReturnType<typeof measure>;
function faults(m: Metrics | null, target: Target) {
  if (!m) return ["no-pairs"];
  const veto: string[] = [];
  const limit = target === "fuel" ? 0.1 : 1;
  if (!(m.baselineMae > 0 && m.mae <= limit && m.mae <= 0.9 * m.baselineMae)) veto.push("mae");
  if (m.under > limit / 2 || m.under > m.baselineUnder) veto.push("underprediction");
  if (m.underFrequency > m.baselineUnderFrequency) veto.push("under-frequency");
  if (target === "pace" && (m.over > 0.5 || m.over > m.baselineOver)) veto.push("overprediction");
  if (m.coverage === null || m.coverage < 0.9) veto.push("interval-coverage");
  if (m.relativeWidth === null || m.relativeWidth > 0.2 || m.width === 0) veto.push("interval-width");
  if (m.drift > 0.1) veto.push("drift");
  return veto;
}
export function compare(pairs: Pair[], target: Target) {
  const metrics = pairs.length ? measure(pairs) : null;
  return { metrics, veto: faults(metrics, target) };
}

// One draw selects the entire event, BOTH predictors and all their paired labels.
export function bootstrap(events: Metrics[]) {
  if (!events.length) throw Error("empty");
  const draws = 10000, seed = 612;
  let state = seed;
  const mae: number[] = [], under: number[] = [];
  for (let i = 0; i < draws; i++) {
    let a = 0, b = 0;
    for (let j = 0; j < events.length; j++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const m = events[Math.floor(state / 4294967296 * events.length)];
      a += m.mae - m.baselineMae;
      b += m.under - m.baselineUnder;
    }
    mae.push(a / events.length);
    under.push(b / events.length);
  }
  const upper = (xs: number[]) => xs.sort((a, b) => a - b)[Math.ceil(draws * 0.95) - 1];
  return { draws, seed, clusters: events.length, upper95: { mae: upper(mae), under: upper(under) } };
}

type Reading = { issued: boolean; reference: boolean; pair?: Pair };
type Chance = {
  index: number;
  regime: string;
  transition: string;
  started: boolean;
  fuel: Reading;
  pace: Reading;
};
const none = () => ({ issued: false, reference: false });
const seconds = (q: LineLap) => (q.endMs - q.startMs) / 1000;
function adjacent(a: Saved, b: Saved) {
  return a.lap + 1 === b.lap && a.segment === b.segment && a.endMs === b.startMs &&
    a.endedUs === b.startedUs && a.endedAt === b.startedAt && a.endGapMs === b.startGapMs;
}
function chances(input: Replay) {
  const all: Chance[] = [];
  for (const [index, r] of input.races.entries()) {
    const laps = new Map(r.rows.map((q) => [q.lap, q]));
    for (let n = 3; n <= r.completed; n++) {
      const s = laps.get(n), next = laps.get(n + 1), t = laps.get(n + 2);
      const regime = s?.regime ?? "unknown";
      const c: Chance = {
        index,
        regime,
        transition: `${regime}>${t?.regime ?? "unknown"}`,
        started: n + 2 <= r.started,
        fuel: none(),
        pace: none(),
      };
      all.push(c);
      if (!c.started || !s) continue;
      // Independent estimator availability even if worker issue is absent.
      const cutoff = s.frozen?.features?.forecast.knownAt ?? s.knownAt;
      const window = [s];
      while (window.length < 20) {
        const p = laps.get(n - window.length);
        if (!p || !adjacent(p, window[0]) || p.regime !== regime || p.knownAt > cutoff) break;
        window.unshift(p);
      }
      const paceRef = averageLapSecondsFromLaps(window.map(seconds));
      c.pace.reference = paceRef !== null;
      const samples: number[] = [];
      for (const q of window.slice().reverse()) {
        if (q.startMl == null || q.endMl == null || (q !== s && q.endMl !== laps.get(q.lap + 1)?.startMl)) {
          break;
        }
        samples.unshift((q.startMl - q.endMl) / 1000);
      }
      c.fuel.reference = estimateFuelPerLap(samples).perLap != null;
      const confirmed = s.confirmedAt;
      if (
        !next || !Number.isSafeInteger(confirmed) || confirmed! < s.knownAt ||
        confirmed! + 1 >= next.endedAt || confirmed! >= next.knownAt
      ) continue;
      if (
        !Number.isSafeInteger(cutoff) || cutoff < s.knownAt || cutoff > confirmed! ||
        (t && confirmed! + 1 >= t.startedAt)
      ) continue;
      const run = (source: Saved, asOf: number) =>
        processLineWindow({
          source: source.revision,
          token: "offline",
          since: 0,
          asOf,
          laps: [...input.history, ...r.rows.filter((q) => q.knownAt <= asOf)],
        });
      // Replay for integrity only. Never substitute a reconstructed prediction.
      const audit = run(s, cutoff);
      const f = s.frozen;
      c.fuel.issued = f?.status === "issued" && isDeepStrictEqual(f, audit.frozen) &&
        cutoff - f.model.trainedThrough < 7 * 86400000;
      c.pace.issued = !!s.pace && isDeepStrictEqual(s.pace, audit.pace);
      if (!t || !adjacent(s, next) || !adjacent(next, t)) continue;
      if (
        c.pace.issued && s.pace && paceRef != null &&
        isDeepStrictEqual(s.pace.revisions, window.map((q) => q.revision))
      ) {
        c.pace.pair = { actual: seconds(t), prediction: s.pace.seconds, baseline: paceRef, radius: null };
      }
      if (
        c.fuel.issued && f?.status === "issued" &&
        isDeepStrictEqual(f.features.forecast.baselineSamples, samples)
      ) {
        const a = run(t, Math.max(t.knownAt, next.knownAt)).attempt;
        if (
          a?.status === "paired" && a.id === s.revision && a.revision === t.revision &&
          a.baseline === estimateFuelPerLap(f.features.forecast.baselineSamples).perLap
        ) {
          c.fuel.pair = {
            prediction: f.prediction,
            actual: a.actual,
            baseline: a.baseline,
            radius: a.radius,
          };
        }
      }
    }
  }
  return all;
}

function cohort(rows: Chance[], target: Target, count: number) {
  function summarize(group: Chance[], minimum: number) {
    const started = group.filter((c) => c.started).map((c) => c[target]);
    const pairs = started.flatMap((r) => r.pair ? [r.pair] : []);
    const { metrics, veto } = compare(pairs, target);
    const issued = started.filter((r) => r.issued).length,
      reference = started.filter((r) => r.reference).length;
    if (pairs.length < minimum) veto.push("pair-count");
    if (!started.length || pairs.length < 0.9 * started.length) veto.push("pair-coverage");
    if (issued < reference) veto.push("issue-coverage");
    return {
      opportunities: started.length,
      notStarted: group.length - started.length,
      issued,
      reference,
      paired: pairs.length,
      notIssuedOrUnverified: started.length - issued,
      issuedUnpaired: issued - pairs.length,
      pairCoverage: started.length ? pairs.length / started.length : null,
      metrics,
      veto,
    };
  }
  const races = Array.from({ length: count }, (_, i) => summarize(rows.filter((c) => c.index === i), 20));
  const pooled = summarize(rows, 200);
  const scored = races.flatMap((r) => r.metrics ? [r.metrics] : []);
  const equalRace = scored.length === count ? { ...scored[0] } : null;
  if (equalRace) {
    for (const key of Object.keys(equalRace) as (keyof Metrics)[]) {
      const values = scored.map((m) => m[key]);
      if (values.every((v): v is number => v !== null)) equalRace[key] = mean(values);
    }
  }
  const ci = equalRace ? bootstrap(scored) : null;
  const veto = new Set([...pooled.veto, ...faults(equalRace, target)]);
  if (count !== 10) veto.add("holdout-count");
  if (races.some((r) => r.veto.length)) veto.add("race-veto");
  if (!ci || ci.upper95.mae >= 0 || ci.upper95.under > 0) veto.add("bootstrap");
  if (rows.some((c) => c.started && c.transition.includes("unknown"))) veto.add("unknown");
  return { races, pooled, equalRace, bootstrap: ci, veto: [...veto] };
}

function validate(d: Replay) {
  const events = new Set<string>(), sessions = new Set<string>(), ids = new Set<string>();
  let scope: string | undefined, end = -1;
  const key = (x: string) => typeof x === "string" && x.length > 0 && x.trim() === x;
  function check(q: Saved) {
    const identity = JSON.stringify([
      q.owner,
      q.device,
      q.context,
      q.policyVersion,
      q.scope.driver,
      q.scope.car,
      q.scope.track,
      q.scope.layout,
    ]);
    scope ??= identity;
    if (
      scope !== identity || q.sessionType !== "Race" || ids.has(q.revision) ||
      ![
        q.owner,
        q.device,
        q.context,
        q.scope.driver,
        q.scope.car,
        q.scope.layout,
        q.session,
        q.revision,
        q.segment,
      ].every(key) ||
      !["free", "traffic", "caution", "unknown"].includes(q.regime) ||
      ![
        q.lap,
        q.sessionStartedAt,
        q.startedAt,
        q.endedAt,
        q.startedUs,
        q.endedUs,
        q.startMs,
        q.endMs,
        q.knownAt,
        q.policyVersion,
        q.scope.track,
      ].every((x) => Number.isSafeInteger(x) && x >= 0) ||
      // Match processLineWindow even for targets never replayed as fuel or source rows.
      ![q.startGapMs, q.endGapMs].every((n) => Number.isInteger(n) && n >= 1 && n <= 250) ||
      Math.floor(q.startedUs / 1000) - 250 !== q.startedAt ||
      Math.floor(q.endedUs / 1000) - 250 !== q.endedAt ||
      q.policyVersion < 1 || q.lap < 1 || q.startedAt < q.sessionStartedAt || q.endedAt <= q.startedAt ||
      q.knownAt < q.endedAt || seconds(q) < 1 || seconds(q) > 1800 ||
      ![q.startMl, q.endMl].every((v) => v === undefined || Number.isSafeInteger(v) && v >= 0)
    ) throw Error("invalid-row");
    ids.add(q.revision);
  }
  for (const q of d.history) {
    check(q);
    sessions.add(q.session);
    if (!Number.isSafeInteger(q.closedAt) || q.closedAt! < q.knownAt) throw Error("open-history");
    end = Math.max(end, q.closedAt!);
  }
  if (!d.races.length || d.races.length > 10) throw Error("holdout");
  for (const r of d.races) {
    if (
      !key(r.event) || !key(r.session) || events.has(r.event) || sessions.has(r.session) ||
      !Array.isArray(r.rows) ||
      !Number.isSafeInteger(r.completed) || r.completed < 0 || r.completed > 10000 ||
      ![r.completed, r.completed + 1].includes(r.started)
    ) throw Error("invalid-log");
    sessions.add(r.session);
    events.add(r.event);
    const seen = new Set<number>();
    for (const q of r.rows) {
      check(q);
      if (
        q.session !== r.session || q.sessionStartedAt !== r.rows[0].sessionStartedAt ||
        q.sessionStartedAt <= end || q.lap > r.completed || seen.has(q.lap)
      ) throw Error("overlap");
      seen.add(q.lap);
    }
    for (const q of r.rows) end = Math.max(end, q.knownAt);
  }
}
export function evaluate(d: Replay) {
  validate(d);
  const rows = chances(d);
  function report(target: Target) {
    const split = (key: "regime" | "transition"): Record<string, ReturnType<typeof cohort>> =>
      Object.fromEntries(
        [...new Set(rows.filter((r) => r.started).map((r) => r[key]))].map(
          (k) => [k, cohort(rows.filter((r) => r[key] === k), target, d.races.length)],
        ),
      );
    const byRegime = split("regime"), transitions = split("transition");
    const result = cohort(rows, target, d.races.length);
    if ([...Object.values(byRegime), ...Object.values(transitions)].some((c) => c.veto.length)) {
      result.veto.push("cohort-veto");
    }
    return { ...result, byRegime, transitions };
  }
  return {
    protocol: "F6-SG1",
    shadowOnly: true,
    practiceEvidence: false,
    decision: "NO-GO",
    unverified: [
      "independent-log-and-confirmation",
      "rights-and-current-revisions",
      "history-eligibility",
      "strategy-snapshot",
      "dry-run-reserve-finish",
      "pace-interval",
    ],
    fuel: report("fuel"),
    pace: report("pace"),
  };
}

export function demo(): Replay {
  const history: Saved[] = [], races: Replay["races"] = [];
  for (let n = 0; n < 22; n++) {
    let ml = 80000;
    const rows: Saved[] = [];
    for (const row of race(n)) {
      const { usedLitres, ...base } = row;
      const startMl = ml;
      ml -= Math.round(1000 * (n === 21 ? (row.lap === 10 ? 3.5 : 3) : usedLitres));
      const q: Saved = {
        ...base,
        revision: issue(row).id,
        startMl,
        endMl: ml,
        startGapMs: 50,
        endGapMs: 50,
        startedUs: (row.startedAt + 250) * 1000,
        endedUs: (row.endedAt + 250) * 1000,
      };
      if (n === 21 && row.lap === 10) q.regime = "caution";
      rows.push(q);
      const { frozen, pace } = processLineWindow({
        laps: [...history, ...rows],
        since: 0,
        source: q.revision,
        token: "synthetic",
        asOf: q.knownAt + 300,
      });
      Object.assign(q, { frozen, pace, confirmedAt: q.knownAt + 400 });
    }
    if (n < 20) { for (const q of rows) history.push({ ...q, closedAt: rows.at(-1)!.knownAt + 500 }); }
    else races.push({ event: `demo-${n}`, session: rows[0].session, completed: 10, started: 10, rows });
  }
  return { history, races };
}
if (import.meta.main) {
  try {
    const mode = Deno.args[0];
    if (Deno.args.length !== 1 || !["--demo", "--stdin"].includes(mode)) throw Error("usage");
    const data = mode === "--demo" ? demo() : await new Response(Deno.stdin.readable).json();
    console.log(
      JSON.stringify({ source: mode === "--demo" ? "synthetic" : "unverified-replay", ...evaluate(data) }),
    );
    Deno.exitCode = 2;
  } catch {
    console.error("Invalid shadow replay. Use --demo or --stdin. NO-GO");
    Deno.exitCode = 1;
  }
}
