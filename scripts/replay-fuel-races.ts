#!/usr/bin/env -S deno run --cached-only --no-lock --no-config --deny-net --unstable-sloppy-imports
/** Synthetic, deterministic worker-boundary replay. No production data or I/O. */
import { freezeFuelFeatures, freezeFuelRace, reportFuelRaces, scoreFuelRace,
  type ClosedFuelRace, type RaceFuelLap } from "../src/features/endurance/pitwall/learning/fuelRaceReplay.ts";

const identity = { owner: "synthetic", device: "test", policyVersion: 1,
  context: JSON.stringify(["synthetic", "test", "driver", "car", 1, "layout"]) };
export function race(n: number, size = 10): RaceFuelLap[] {
  const sessionStartedAt = n * 10_000_000;
  return Array.from({ length: size }, (_, i) => {
    const startMs = i * 90000, endMs = startMs + 90000;
    const usedLitres = [3, 3, 3, 3, 3.06, 3.06, 3.121, 3.121, 3.183, 3.183][i] ?? 3;
    return { ...identity, scope: { driver: "driver", car: "car", track: 1, layout: "layout" },
      session: `race-${n}`, sessionType: "Race", segment: `stint-${n}`, sessionStartedAt,
      lap: i + 1, startMs, endMs, startedAt: sessionStartedAt + startMs, endedAt: sessionStartedAt + endMs,
      knownAt: sessionStartedAt + endMs + 100, regime: "free", revision: `${n}-${i + 1}`,
      usedLitres: n >= 10 && n < 15 && i === 9 ? 3.2 : usedLitres };
  });
}
export function snapshot(laps: RaceFuelLap[], source: RaceFuelLap) {
  return { ...identity, allowed: true, since: 0, asOf: source.knownAt, laps };
}
export function issue(q: RaceFuelLap) {
  return { id: `00000000-0000-4000-8000-${String(q.startedAt).padStart(12, "0")}`,
    sourceRevision: q.revision, session: q.session, sourceLap: q.lap };
}
export function earlierRaces() {
  const history: ClosedFuelRace[] = [], laps: RaceFuelLap[] = [];
  for (let n = 0; n < 20; n++) {
    const rows = race(n);
    laps.push(...rows);
    const features = rows.slice(2, -2).map(q => freezeFuelFeatures(snapshot(rows, q), issue(q))!);
    history.push({ session: rows[0].session, closedAt: rows.at(-1)!.knownAt + 1, features });
  }
  return { history, laps };
}

export function replay() {
  const { history, laps } = earlierRaces();
  const attempts = [];
  for (const n of [20, 21]) {
    const rows = race(n, n === 20 ? 10 : 5);
    if (n === 21) Object.assign(rows[4], { usedLitres: 3.3, regime: "caution" });
    const features = [];
    const pending = new Map<number, ReturnType<typeof freezeFuelRace>>();
    for (const q of rows) {
      laps.push(q);
      const current = snapshot(laps, q);
      const due = pending.get(q.lap);
      if (due) attempts.push(scoreFuelRace(due, current));
      if (q.lap < 3) continue;
      const frozen = freezeFuelRace(current, issue(q), history);
      if (frozen.features) features.push(frozen.features);
      pending.set(q.lap + 2, frozen);
    }
    for (const [lap, frozen] of pending) {
      if (lap > rows.length) attempts.push(scoreFuelRace(frozen, snapshot(laps, rows.at(-1)!)));
    }
    history.push({ session: rows[0].session, closedAt: rows.at(-1)!.knownAt + 1, features });
  }
  const report = reportFuelRaces(attempts);
  if (report.paired !== 7 || report.scoredRaces !== 2 || report.races[1].metrics?.coverage !== 0) {
    throw new Error("Synthetic shadow replay failed");
  }
  return report;
}
if ("main" in import.meta && import.meta.main) console.log(JSON.stringify({ synthetic: true, shadowOnly: true, ...replay() }, null, 2));
