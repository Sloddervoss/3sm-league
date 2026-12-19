import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { collect } from "../../../scripts/tyre-intelligence/replay.mjs";
import { apply } from "../../../scripts/tyre-intelligence/worker.mjs";
const scenario = process.argv[2];
assert(
  /^zonetest_[a-z]+$/.test(process.env.PGDATABASE) &&
    process.env.PGDATABASE === "zonetest_" + scenario &&
    process.env.PGHOST.startsWith("/"),
);
function sql(text, worker = false) {
  const input =
    `DO $$ BEGIN IF current_database()<>'zonetest_${scenario}' OR inet_server_addr() IS NOT NULL OR current_setting('listen_addresses')<>'' THEN RAISE EXCEPTION 'fixture required'; END IF; END $$;\n` +
    text;
  return execFileSync(process.env.PSQL_BIN, [
    "-XqAt",
    "-v",
    "ON_ERROR_STOP=1",
    ...(worker ? ["-v", "tyre_worker=1"] : []),
  ], { input, encoding: "utf8" }).trim();
}
const src = readFileSync("scripts/tyre-intelligence/source.sql", "utf8");
const parse = (x) => x ? x.split("\n").map((l) => JSON.parse(l)) : [];
const step = { before: 43, same: 44, after: 45 }[scenario];
const answer = step ? "tyres" : "fuel";
// Only the four interior lap summaries and the independent stop answer are seeded.
// Time-compressed fixture, not a lap validation or a real-world performance test.
const raw = parse(sql(`
insert into simhub_lap_summaries(coverage,content_hash,summary_id,summary_uid,device_id,transport_session_id,delivered_session_id,observed_session_id,current_driver_name,current_driver_id,started_at,ended_at,received_at,lap_number,complete,driver_changed,pit_lap,track_temp_c_mean,fuel_start_litres,abs_lat_accel_integral_g_seconds,valid_duration_seconds)
select (select jsonb_object_agg(k,'{"sampleCount":20,"validDurationSeconds":2,"maxGapSeconds":0.1}'::jsonb) from unnest(array['temperature','fuel','load']) k),md5('fixture-'||i),'fixture-'||i,gen_random_uuid(),device_id::text,session_key,session_key,raw#>>'{shadowRaceV1,race}',driver_name,'11111111-2222-4333-8444-555555555555',t,t+interval '2 seconds',received_at,i,true,false,false,25,71-i,1.6,2
from simhub_tyre_observations cross join generate_series(3,6) i cross join lateral (select observed_at+make_interval(secs=>(i-2)*2) t) x where frame_sequence=1;
insert into simhub_tyre_stop_anchors(device_id,session_key,visit_first_seq,anchor_seq,answer,answered_by,answered_at)
select device_id,session_key,frame_sequence,frame_sequence,'${answer}','11111111-2222-4333-8444-555555555555',clock_timestamp() from simhub_tyre_observations where on_pit_road order by frame_sequence limit 1;
select json_build_object('zones',raw->'wearPercent','wear',wear_fl,'used',sets_used,'avail',sets_available,'evidence',raw->'wearEvidenceV1') from simhub_tyre_observations order by frame_sequence;`));
function denied() {
  assert.equal(sql(src), "");
  const output = sql(src, true);
  assert.equal(parse(output).length, 1);
  const db = new DatabaseSync(":memory:");
  const result = apply(db, output, Date.now());
  db.close();
  assert.deepEqual([
    result.diagnostics.blocks,
    result.diagnostics.wheelSamples,
    result.issued,
    result.scored,
  ], [0, 0, 0, 0]);
}
if (scenario === "off") {
  denied();
  console.log("off: no learning blocks");
} else {
  const plain = parse(sql(src)), output = sql(src, true), rows = parse(output);
  rows.pop();
  assert.equal(plain.length, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].laps.length, 4);
  assert.deepEqual(plain[0].frames, rows[0].frames);
  const frames = rows[0].frames;
  assert.equal(frames.length, raw.length);
  assert.equal(frames.find((f) => f.pit).confirmation.answer, answer);
  const trace = [...new Set(raw.map((x) => x.wear))];
  assert.deepEqual(
    trace,
    ({ mask: [84, 89, 88], noise: [99], unknown: [98, 91] })[scenario] ??
      [99, 98, 91],
  );
  const at = (t) => frames[0].at + t * 250;
  const tick = (t) => frames.find((f) => f.at === at(t));
  assert.deepEqual(
    frames.filter((f) => f.pit).map((f) => f.at),
    [42, 43, 44, 45, 46].map(at),
  );
  assert.equal(tick(47).pit, false);
  if (scenario === "mask") {
    assert.deepEqual([1, 3, 4, 44].map((t) => tick(t).zones[0]), [
      [88, 84, 89],
      [null, null, 89],
      [88, null, 89],
      [88, 84, 89],
    ]);
  } else if (scenario === "noise") {
    for (const t of [4, 44]) assert.equal(tick(t).measured, at(t));
  } else {
    assert.deepEqual(tick(44).zones[0], [99, 91, 99]);
    if (scenario !== "unknown") {
      assert.deepEqual(tick(4).zones[0], [99, 98, 99]);
    }
  }
  const epoch = frames[1].evidence.epoch;
  assert.match(epoch, /^[a-f0-9]{32}$/);
  for (const [i, f] of frames.entries()) {
    const o = raw[i];
    assert.equal(f.seq, i + 1);
    assert.equal(f.wear[0], o.wear);
    assert.deepEqual(
      f.zones,
      ["fl", "fr", "rl", "rr"].map((k) =>
        ["l", "m", "r"].map((p) => o.zones[k]?.[p] ?? null)
      ),
    );
    assert.equal(f.setsUsed, o.used);
    assert.equal(f.setsAvailable, o.avail);
    assert.deepEqual(f.evidence, o.evidence);
    if (!i) {
      assert.equal(f.evidence, null);
      continue;
    }
    const zoneMs = Array(12).fill(at(1)), counterMs = Array(4).fill(at(1));
    if (scenario === "mask") {
      if (f.at === at(3)) zoneMs[0] = null;
      if (f.at >= at(3) && f.at < at(44)) zoneMs[1] = null;
    } else if (scenario !== "noise") {
      if (f.at >= at(4) && scenario !== "unknown") zoneMs[1] = at(4);
      if (f.at >= at(44)) zoneMs[1] = at(44);
    }
    const changed = step && f.at >= at(step);
    if (changed) counterMs[0] = at(step);
    assert.deepEqual(f.sets, [changed ? 2 : 1, 1, 1, 1]);
    assert.deepEqual(f.evidence, { epoch, zoneMs, counterMs });
  }
  const [{ samples, targets }] = collect(plain).groups.values();
  const db = new DatabaseSync(":memory:");
  const result = apply(db, output, Date.now());
  db.close();
  const pairs = samples.map((
    { wheel, start, end, laps, rate },
  ) => [wheel, start - at(0), end - at(0), laps, rate]);
  console.log(
    scenario,
    JSON.stringify({
      trace,
      pairs,
      lf: result.byKind.race[0],
      rejected: result.diagnostics.wheelRejections,
    }),
  );
  assert.deepEqual(
    pairs,
    scenario === "control" ? [[0, 1000, 11000, 5, 1.4]] : [],
  );
  assert.deepEqual(targets, []);
  if (step) assert.equal(result.diagnostics.wheelRejections.unproven_change, 1);
  assert.equal(result.diagnostics.wheelSamples, samples.length);
  assert.equal(result.issued, 0);
  assert.equal(result.scored, 0);
  for (const [w, e] of result.byKind.race.entries()) {
    const label = w === 0 && ["control", "unknown"].includes(scenario);
    assert.equal(e.endLabels, +label);
    assert.equal(e.candidates, +(label || !!step && w === 0));
    assert.equal(e.intervals, +(w === 0 && scenario === "control"));
    for (const order of ["before", "same", "after"]) {
      assert.equal(e[order], +(w === 0 && scenario === order));
    }
  }
  sql("update pitwall_learning.account_policy set personal_fit_enabled=false;");
  denied();
}
