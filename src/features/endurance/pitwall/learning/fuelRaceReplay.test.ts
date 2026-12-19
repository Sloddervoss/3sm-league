import { describe, expect, it } from "vitest";
import { earlierRaces, issue, race, replay, snapshot } from "../../../../../scripts/replay-fuel-races";
import { fitFuelCandidate } from "./fuelCandidate";
import { freezeFuelFeatures, freezeFuelRace, reportFuelRaces, scoreFuelRace } from "./fuelRaceReplay";

function fixture() {
  const { history, laps } = earlierRaces();
  const rows = race(20);
  const current = snapshot([...laps, ...rows], rows[2]);
  const request = issue(rows[2]);
  const later = { ...current, asOf: rows[4].knownAt };
  const frozen = freezeFuelRace(current, request, history);
  if (frozen.status !== "issued") throw Error(frozen.reason);
  return { history, rows, current, request, later, frozen };
}

describe("fitted race shadow", () => {
  it.each([1, 10])("rejects one wholly missed race with %i labels even if lap coverage passes", count => {
    const examples = Array.from({ length: 20 }, (_, i) => Array.from({ length: i === 19 ? count : 10 }, (_, j) => {
      const t = i * 10000 + j * 100;
      return { id: `${i}:${j}`, owner: "o", context: "c", session: String(i), sessionStartedAt: i * 10000,
        featureKnownAt: t, targetStartedAt: t + 10, labelKnownAt: t + 80, qualified: true,
        previousLitres: 3, baselineSamples: [3, 3, 3], usedLitres: i === 19 ? 3.3 : 3.06 };
    })).flat();
    const fit = fitFuelCandidate(examples, 200000)!;
    expect(fit.metrics.coverage).toBe(40 / (40 + count));
    expect(fit.metrics.equalSession.coverage).toBe(0.8);
    expect(fit.metrics.perSession[4].mae).toBeCloseTo(0.24);
    expect(fit.eligible).toBe(false);
  });
  it("uses the actual lag fit, nonzero calibrated radius and pre-target EST; never returns a promotion", () => {
    const { frozen, rows, later } = fixture();
    expect(frozen.model.exampleIds).toHaveLength(120);
    expect(frozen.model.ratio).toBeCloseTo(1.02, 3);
    expect(frozen.prediction).toBeCloseTo(3.06, 3);
    expect(frozen.lower).toBeLessThan(frozen.prediction);
    expect(frozen.features.baseline).toBe(3);
    expect(frozen.features.revisions).toEqual(["20-1", "20-2", "20-3"]);
    expect(frozen.features.forecast.targetLap).toBe(5);
    expect(frozen).not.toHaveProperty("eligible");
    expect(Object.isFrozen(frozen.features.forecast.baselineSamples)).toBe(true);
    rows[4].regime = "caution";
    rows[4].usedLitres = 4;
    rows[4].endMs += 90000;
    expect(scoreFuelRace(JSON.parse(JSON.stringify(frozen)), later)).toMatchObject({ status: "paired", actual: 4, regime: "free" });
  });
  it("does not train on current, later, open or late-closed races, or future measurements", () => {
    const { frozen, history, rows, current, request } = fixture();
    rows[3].usedLitres = 12;
    rows[4].usedLitres = 14;
    const closedAt = rows[0].sessionStartedAt;
    expect(freezeFuelRace(current, request, [...history, { ...history[0], closedAt },
      { ...history[1], session: request.session }])).toEqual(frozen);
    for (const cutoff of [closedAt, closedAt + 1, NaN]) {
      expect(freezeFuelRace(current, request, [{ ...history[0], closedAt: cutoff }, ...history.slice(1)])).toMatchObject({ reason: "no-fit" });
    }
  });
  it.each([4, 5])("rejects issuance once lap %i is visible, even in isolation", lap => {
    const { current, rows, request, history, frozen } = fixture();
    const visible = rows[lap - 1];
    const delayed = { ...current, asOf: visible.knownAt,
      laps: current.laps.filter(q => q.session !== request.session || q.lap <= 3 || q === visible) };
    expect(freezeFuelFeatures(delayed, request)).toBeNull();
    expect(freezeFuelRace(delayed, request, history)).toMatchObject({ status: "refused", reason: "inputs-unavailable" });
    expect(freezeFuelRace(current, request, history)).toEqual(frozen);
  });
  it("pins the single training pair's intervening revision through serialization", () => {
    const { current, later, request, history } = fixture();
    history[0].features = history[0].features.slice(0, 1);
    const saved = JSON.parse(JSON.stringify(freezeFuelRace(current, request, history)));
    expect(scoreFuelRace(saved, later).status).toBe("paired");
    const mid = later.laps[3];
    expect(saved.model.revisions).toContain(mid.revision);
    mid.revision += "r";
    expect(scoreFuelRace(saved, later)).toMatchObject({ reason: "invalidated" });
    mid.endMs--;
    expect(scoreFuelRace(saved, later)).toMatchObject({ reason: "invalidated" });
    expect(freezeFuelRace(current, request, history)).toMatchObject({ reason: "no-fit" });
  });
  it("rejects both scores across a target correction in either order, but retains an independent pair", () => {
    const { frozen, rows, later, history } = fixture();
    const first = scoreFuelRace(frozen, later);
    const other = freezeFuelRace({ ...later, asOf: rows[3].knownAt }, issue(rows[3]), history);
    const independent = scoreFuelRace(other, { ...later, asOf: rows[5].knownAt });
    expect(independent.status).toBe("paired");
    rows[4].revision += "r";
    rows[4].usedLitres = 4;
    const corrected = scoreFuelRace(frozen, later);
    expect(first).toMatchObject({ status: "paired", actual: 3.06 });
    expect(corrected).toMatchObject({ status: "paired", actual: 4 });
    const attempts = [first, independent, corrected];
    const report = reportFuelRaces(attempts);
    expect(report).toEqual(reportFuelRaces([...attempts].reverse()));
    expect(report).toMatchObject({ paired: 1, equalRace: reportFuelRaces([independent]).equalRace });
    expect(report.races[0].refusals).toEqual({ ambiguous: 2 });
    expect(report.byIssueRegime[0].paired).toBe(1);
    expect(reportFuelRaces([first, corrected]).equalRace).toBeNull();
    expect(reportFuelRaces([first, JSON.parse(JSON.stringify(first))]).paired).toBe(1);
  });
  it("prevents hindsight reconstruction after a revision or a delayed input", () => {
    const { current, request, history } = fixture();
    current.laps[0].knownAt = history[0].features[0].forecast.knownAt + 1;
    expect(freezeFuelRace(current, request, history)).toMatchObject({ model: { exampleIds: expect.not.arrayContaining([history[0].features[0].forecast.id]) } });
    current.laps[0].revision += "-new";
    // Every remaining example from the first session relied on that same revision.
    expect(freezeFuelRace(current, request, history)).toMatchObject({ reason: "no-fit" });
  });
  it("refuses stale source revisions and inputs arriving after the cutoff", () => {
    const { rows, current, request } = fixture();
    expect(freezeFuelFeatures(current, { ...request, sourceRevision: "other" })).toBeNull();
    rows[0].knownAt = current.asOf + 1;
    expect(freezeFuelFeatures(current, request)).toBeNull();
  });
  it("does not borrow a free fit in traffic or pool distinct contexts", () => {
    const { history, current, request, rows, later } = fixture();
    rows[2].regime = "traffic";
    const rejected = freezeFuelRace(current, request, history);
    expect(rejected).toMatchObject({ status: "refused", reason: "no-fit" });
    const result = scoreFuelRace(rejected, later);
    const report = reportFuelRaces([result]);
    expect(report.byIssueRegime.find(g => g.regime === "traffic")).toMatchObject({ attempts: 1, equalRace: null });
    expect(() => reportFuelRaces([result, { ...result, scope: "another" }])).toThrow("mixed-fuel-scope");
  });
  it("rejects non-independent history and does not invent a missing EST", () => {
    const { history, current, request, rows } = fixture();
    const duplicate = freezeFuelRace(current, request, [...history, history[0]]);
    expect(duplicate).toMatchObject({ status: "refused", reason: "duplicate-race" });
    rows[0].usedLitres = 12;
    expect(freezeFuelFeatures(current, request)).toBeNull();
  });
  it.each(["revoked", "expired", "revised-training", "revised-source", "conflict", "policy", "missing", "late", "segment", "driver", "Practice", "Offline Testing"])("refuses %s and leaves errors unknown", fault => {
    const { rows, later, frozen } = fixture();
    switch (fault) {
      case "revoked": later.allowed = false; break;
      case "expired": later.since++; break;
      case "revised-training": later.laps[0].revision += "-new"; break;
      case "revised-source": rows[0].revision += "-new"; break;
      case "conflict": later.laps.push({ ...rows[4], revision: "other" }); break;
      case "policy": later.policyVersion++; break;
      case "missing": later.asOf--; break;
      case "late": rows[4].startedAt = frozen.features.forecast.knownAt + 1; break;
      case "segment": rows[4].segment = "after-refuel"; break;
      case "driver": rows[4].context = "other"; break;
      default: Object.assign(rows[4], { sessionType: fault });
    }
    const report = reportFuelRaces([scoreFuelRace(frozen, later)]);
    expect(report.paired).toBe(0);
    expect(report.races[0].metrics).toBeNull();
    expect(report.equalRace).toBeNull();
  });
  it("keeps session origin across sliding windows, orders by lap, and refuses broken source evidence", () => {
    const rows = race(22, 25), q = rows[22];
    const current = snapshot([...rows].reverse(), q);
    const features = freezeFuelFeatures(current, issue(q))!;
    expect(features.forecast.sessionStartedAt).toBe(rows[0].startedAt);
    expect(features.revisions).toHaveLength(20);
    expect(features.revisions.at(-1)).toBe(q.revision);
    rows[21].endMs--;
    expect(freezeFuelFeatures(current, issue(q))).toBeNull();
  });
  it("counts retries once and reports a missed short race even after a regime change", () => {
    const { frozen, later } = fixture();
    const score = scoreFuelRace(frozen, later);
    expect(reportFuelRaces([score, score]).paired).toBe(1);
    const r = replay();
    expect(r.equalRace?.coverage).toBe(0.5);
    expect(r.equalRace?.mae).toBeCloseTo((r.races[0].metrics!.mae + r.races[1].metrics!.mae) / 2);
    expect(r.byIssueRegime[0].paired).toBe(7);
    expect(r.byIssueRegime[2].equalRace).toBeNull();
  });
});
