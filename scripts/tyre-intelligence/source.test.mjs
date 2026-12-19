import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

import { DatabaseSync } from 'node:sqlite';
import { apply } from './worker.mjs';
import { buildReport } from './reporter.mjs';
import { collect } from './replay.mjs';

const source = readFileSync(new URL('./source.sql',import.meta.url),'utf8');
async function fixture(t) {
  const db = new PGlite();
  t.after(()=>db.close());
  await db.exec(`
    CREATE SCHEMA pitwall_learning;
    CREATE TABLE pitwall_learning.runtime_settings AS SELECT 1 id,true capture_enabled,true shadow_enabled,true worker_enabled;
    CREATE TABLE pitwall_learning.account_policy AS SELECT id owner_user_id,1 policy_version,
      now()-interval '1 year' created_at,now()-interval '1 year' updated_at,true capture_enabled,true personal_fit_enabled,
      src::smallint retention_source_days,pred::smallint retention_forecast_days FROM (VALUES (1,2,7),(2,180,90)) p(id,src,pred);
    CREATE TABLE simhub_devices AS SELECT owner_user_id id,owner_user_id,null::timestamptz revoked_at,
      null::timestamptz expires_at FROM pitwall_learning.account_policy;
    CREATE TABLE simhub_tyre_observations AS SELECT id device_id,age_days::text session_key,
      now()-make_interval(days=>age_days) received_at,now() observed_at,1 frame_sequence,'test' driver_name,
      1 endurance_event_id,1 endurance_team_id,1 lap,false on_pit_road,10 fuel_litres,1 set_fl,1 set_fr,1 set_rl,1 set_rr,
      90 wear_fl,90 wear_fr,90 wear_rl,90 wear_rr,'sim_refresh' trigger,
      jsonb_build_object('shadowRaceV1',jsonb_build_object('owner',id,'inCar',true,'capturedAt',now(),
        'race',age_days,'driver','test','car','car','track',id,'layout','layout','compound','dry')) raw
      FROM simhub_devices CROSS JOIN (VALUES (1),(3),(31)) ages(age_days);
    CREATE TABLE simhub_lap_summaries AS SELECT device_id::text,session_key transport_session_id,
      session_key delivered_session_id,session_key observed_session_id,driver_name current_driver_name,1 current_driver_id,
      received_at started_at,received_at ended_at,received_at,1 lap_number,true complete,false driver_changed,false pit_lap,
      null::text[] invalid_reasons,20 track_temp_c_mean,10 fuel_start_litres,1 abs_lat_accel_integral_g_seconds,1 valid_duration_seconds
      FROM simhub_tyre_observations;
    CREATE TABLE simhub_tyre_stop_anchors (device_id int,session_key text,visit_first_seq int,endurance_event_id int,
      endurance_team_id int,answer text,answered_at timestamptz);
  `);
  return db;
}

// Resolve psql's worker branch, leaving both SQL statements intact.
const sql = source
    .replace(/\\else[\s\S]*?\\endif/,'').replace(/^\\.*$/gm,'');

test('private SQL applies independent source and prediction limits before building blocks', async t => {
  const db = await fixture(t);
  const results = await db.exec(sql);
  const blocks = results[2].rows.map(({json_build_object:b})=>[b.trackId,b.predictionDays]).sort();
  assert.deepEqual(blocks,[[1,7],[2,30],[2,30]]);
});

test('authorized Race: two visits, measured service, clean interior laps and confirmed fuel exit', async t => {
  const db = await fixture(t);
  const ledger = new DatabaseSync(':memory:');
  t.after(() => ledger.close());
  await db.exec(`
    TRUNCATE simhub_lap_summaries,simhub_tyre_observations;
    CREATE TABLE origin AS SELECT now()-interval '10 minutes' t;
    INSERT INTO simhub_tyre_observations
    SELECT 1,'transport',t+make_interval(secs=>s+0.1),t+make_interval(secs=>measured),s,'test',
      1,1,lap,pit,fuel,c,c,c,c,w,w,w,w,'sim_refresh',
      jsonb_build_object('shadowRaceV1',jsonb_build_object('owner',1,'inCar',true,'capturedAt',t+make_interval(secs=>s),
        'race','race1','driver','test','car','car','track',42,'layout','layout','compound',0))
    FROM origin CROSS JOIN (VALUES
      (1,1,1,false,10,1,80),(2,1,1,true,10,1,80),(20,20,1,true,40,2,98),(21,20,1,false,40,2,98),
      (51,20,2,false,39,2,98),(141,20,3,false,36,2,98),(231,20,4,false,33,2,98),
      (240,20,4,true,32,2,98),(260,260,4,true,45,2,92),(261,260,4,false,45,2,92)
    ) f(s,measured,lap,pit,fuel,c,w);
    INSERT INTO simhub_lap_summaries SELECT '1','transport','transport','race1','test',1,
      t+make_interval(secs=>s),t+make_interval(secs=>s+90),t+make_interval(secs=>s+91),
      lap,true,false,false,null,25,38,72,90 FROM origin CROSS JOIN (VALUES(3,50),(4,140)) l(lap,s);
  `);
  async function replay() {
    const result = await db.exec(sql);
    const rows = result.slice(2,4).flatMap(r => r.rows.map(row => row.json_build_object));
    const snapshot = rows.map(x => JSON.stringify(x)).join('\n');
    const now = rows.at(-1).completeAt;
    const { diagnostics } = apply(ledger,snapshot,now);
    const { rows:[report] } = buildReport(ledger,snapshot,now);
    assert.equal(report.wheelSamples, diagnostics.wheelSamples);
    assert.equal(report.issued,0);
    assert.equal(report.scored,0);
    assert.equal(report.mae,null);
    assert.equal(report.baselineMae,null);
    return {report, samples:[...collect(rows.slice(0,-1)).groups.values()][0].samples};
  }
  const audit = source.split('\\if')[0]+readFileSync(new URL('./audit.sql',import.meta.url),'utf8');
  const opportunities = async () => (await db.exec(audit))[2].rows[0].json_build_object.opportunitiesByKind;
  const [before] = await opportunities();
  assert.equal(before.blocksWithTwoPotentialAnchors,0);
  const unconfirmed = await replay();
  assert.deepEqual(unconfirmed.report.rejected,{unknown_pit:4});
  assert.equal(unconfirmed.report.wheelSamples,0);
  await db.exec(`INSERT INTO simhub_tyre_stop_anchors SELECT 1,'transport',240,1,1,'fuel',t+interval '265 seconds' FROM origin`);
  const {report,samples} = await replay();
  assert.equal(report.cleanLaps,2);
  assert.equal(report.wheelSamples,4);
  assert.deepEqual(samples.map(s => [s.wheel,s.laps,s.rate]),[[0,3,2],[1,3,2],[2,3,2],[3,3,2]]);
  const [race] = await opportunities();
  assert.equal(race.blocksWithTwoPotentialAnchors,1);
  assert.equal(race.exits,2);
  assert.equal(race.linkedAnswers,1);
  await db.exec('UPDATE simhub_tyre_observations SET observed_at=received_at WHERE frame_sequence=261');
  assert.deepEqual((await replay()).report.rejected,{invalid_frame:4});
  await db.exec('UPDATE pitwall_learning.account_policy SET personal_fit_enabled=false');
  assert.deepEqual(await opportunities(),[]);
  assert.deepEqual((await db.exec(sql))[2].rows,[]);
});
