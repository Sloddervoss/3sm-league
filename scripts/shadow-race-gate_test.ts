import assert from "node:assert/strict";
import { bootstrap, compare, demo, evaluate } from "./shadow-race-gate.ts";

Deno.test("actual frozen N+2 outputs; a bad race survives averaging and a regime change", () => {
  const data = demo();
  const report = evaluate(data);
  assert.equal(report.practiceEvidence, false);
  const [a, b] = report.fuel.races;
  assert.equal(a.paired, 6);
  assert.equal(a.notStarted, 2);
  assert.equal(a.metrics?.coverage, 1);
  assert.equal(b.metrics?.coverage, 0);
  assert.ok(b.veto.includes("interval-coverage"));
  assert.ok(b.veto.includes("mae"));
  assert.ok(b.veto.includes("underprediction"));
  assert.ok(report.fuel.pooled.metrics!.mae < report.fuel.pooled.metrics!.baselineMae);
  assert.equal(report.fuel.equalRace?.coverage, 0.5);
  assert.equal(report.fuel.byRegime.free.pooled.paired, 12);
  assert.equal(report.fuel.transitions["free>caution"].pooled.paired, 1);
  assert.equal(report.pace.pooled.paired, 12);
  assert.equal(report.pace.pooled.metrics?.coverage, null);
  assert.ok(report.pace.pooled.veto.includes("mae"));
  assert.ok(report.fuel.bootstrap && report.fuel.bootstrap.upper95.mae > 0);
});

Deno.test("JSON replay rechecks saved output against the original worker and disjoint history", () => {
  const data: ReturnType<typeof demo> = JSON.parse(JSON.stringify(demo()));
  const source = data.races[0].rows[2];
  assert.ok(source.frozen?.status === "issued" && source.pace);
  source.frozen = { ...source.frozen, prediction: 3.33 };
  source.pace.seconds = 89;
  const result = evaluate(data);
  assert.equal(result.fuel.pooled.paired, 11);
  assert.equal(result.pace.pooled.paired, 11);
  assert.ok(!JSON.stringify(result).includes(source.revision));
  data.history.push({ ...source, closedAt: source.knownAt + 500 });
  assert.throws(() => evaluate(data));
});

Deno.test("pace uses filtered strategy times rather than the last lap; no tank required", () => {
  const data = demo();
  const rows = data.races[0].rows;
  for (const q of rows) {
    delete q.startMl;
    delete q.endMl;
    delete q.frozen;
    if (q.lap > 3) q.startMs += 60000;
    if (q.lap >= 3) q.endMs += 60000;
  }
  const report = evaluate(data);
  assert.equal(report.fuel.races[0].paired, 0);
  // 90,90,150 leaves only two representative laps at N=3: no reference.
  assert.equal(report.pace.races[0].reference, 5);
  assert.equal(report.pace.races[0].paired, 5);
  assert.equal(report.pace.races[0].metrics?.baselineMae, 0);
});

Deno.test("independent denominator includes gaps, missing label and late confirmation", () => {
  const data = demo();
  const r = data.races[0];
  r.rows[2].confirmedAt = r.rows[4].startedAt;
  r.rows.pop();
  r.rows.splice(5, 1);
  for (const result of [evaluate(data).fuel, evaluate(data).pace]) {
    const a = result.races[0];
    assert.equal(a.opportunities, 6);
    assert.ok(a.paired <= 3);
    assert.ok(a.veto.includes("pair-coverage"));
  }
});

Deno.test("no backfill of missing freezes; pace and fuel independent", () => {
  const data = demo();
  delete data.races[0].rows[2].frozen;
  data.races[1].rows[2].pace = null;
  const { fuel, pace } = evaluate(data);
  assert.equal(fuel.races[0].paired, 5);
  assert.equal(pace.races[0].paired, 6);
  assert.equal(pace.races[1].paired, 5);
  assert.equal(fuel.races[1].paired, 6);
  assert.ok(fuel.races[0].veto.includes("issue-coverage"));
});

Deno.test("ambiguous event, mixed scope or repeated revision invalidates input", () => {
  const d = demo(), r = d.races[1];
  r.event = d.races[0].event;
  assert.throws(() => evaluate(d));
  r.event = "unique";
  r.rows[1].owner = "other";
  assert.throws(() => evaluate(d));
  r.rows[1].owner = r.rows[0].owner;
  r.rows[1].revision = r.rows[0].revision;
  assert.throws(() => evaluate(d));
});

Deno.test("equal-weight paired cluster resampling and frequency veto even with lower MAE", () => {
  const a = compare(
    Array.from({ length: 20 }, () => ({ actual: 3, prediction: 2.99, baseline: 3.2, radius: 0.02 })),
    "fuel",
  );
  assert.ok(a.veto.includes("under-frequency"));
  const b = compare([{ actual: 3, prediction: 3.5, baseline: 3, radius: 0.02 }], "fuel");
  const ci = bootstrap([a.metrics!, b.metrics!]);
  assert.equal(ci.upper95.mae, 0.5);
  assert.equal(ci.draws, 10000);
  assert.deepEqual(ci, bootstrap([a.metrics!, b.metrics!]));
});
