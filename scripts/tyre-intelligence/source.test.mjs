import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

import { DatabaseSync } from 'node:sqlite';
import { apply } from './worker.mjs';
import { buildReport } from './reporter.mjs';
import { collect } from './replay.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
      90 wear_fl,90 wear_fr,90 wear_rl,90 wear_rr,'sim_refresh' trigger,1 sets_used,255 sets_available,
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
      1,1,lap,pit,fuel,c,c,c,c,w,w,w,w,'sim_refresh',c,5-c,
      jsonb_build_object('wearPercent',(SELECT jsonb_object_agg(corner,jsonb_build_object('l',w,'m',w,'r',w))
        FROM unnest(ARRAY['fl','fr','rl','rr']) corner),
        'wearEvidenceV1',jsonb_build_object('epoch',repeat('a',32),
          'zoneMs',array_fill(floor(extract(epoch FROM t+make_interval(secs=>measured))*1000),ARRAY[12]),
          'counterMs',array_fill(floor(extract(epoch FROM t+make_interval(secs=>CASE WHEN c=1 THEN 1 ELSE 20 END))*1000),ARRAY[4])),
        'shadowRaceV1',jsonb_build_object('owner',1,'inCar',true,'capturedAt',t+make_interval(secs=>s),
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
  const opportunities = async () => (await db.exec(aggregate))[2].rows[0].json_build_object.opportunitiesByKind;
  async function intake() {
    const projected=(await db.exec(operator))[2].rows;
    const input=projected.map(x=>JSON.stringify(x.json_build_object)).join('\n');
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('./intake-coverage.mjs',import.meta.url))],{input,encoding:'utf8'});
    assert.equal(result.status,0);
    assert.equal(result.stderr,'');
    return JSON.parse(result.stdout);
  }
  const passive=(await intake()).byKind.race;
  assert.equal(passive.frames,10);
  assert.equal(passive.visits.closed,2);
  assert.equal(passive.trainingIntervals,0);
  assert.equal(passive.firstEndpoints,0);
  const [before] = await opportunities();
  assert.equal(before.blocksWithTwoPotentialAnchors,0);
  const unconfirmed = await replay();
  assert.deepEqual(unconfirmed.report.rejected,{unknown_pit:4,wear_increase:4});
  assert.equal(unconfirmed.report.wheelSamples,0);
  // A higher reading and a counter step do not prove the start of a new set.
  // Positive control: two fuel-only stops, stable counters and comparable zones.
  await db.exec(`UPDATE simhub_tyre_observations SET set_fl=1,set_fr=1,set_rl=1,set_rr=1,
    sets_used=1,sets_available=4,raw=jsonb_set(raw,'{wearEvidenceV1,counterMs}',
      (SELECT raw#>'{wearEvidenceV1,counterMs}' FROM simhub_tyre_observations WHERE frame_sequence=1));
    UPDATE simhub_tyre_observations SET wear_fl=99,wear_fr=99,wear_rl=99,wear_rr=99,
      raw=jsonb_set(raw,'{wearPercent}',(SELECT jsonb_object_agg(corner,jsonb_build_object('l',99,'m',99,'r',99))
        FROM unnest(ARRAY['fl','fr','rl','rr']) corner)) WHERE frame_sequence IN (1,2);
    INSERT INTO simhub_tyre_stop_anchors SELECT 1,'transport',2,1,1,'fuel',t+interval '22 seconds' FROM origin`);
  assert.equal((await replay()).report.wheelSamples,0);
  await db.exec(`INSERT INTO simhub_tyre_stop_anchors SELECT 1,'transport',240,1,1,'fuel',t+interval '265 seconds' FROM origin`);
  const {report,samples} = await replay();
  const trained=(await intake()).byKind.race;
  assert.equal(trained.trainingIntervals,4);
  assert.equal(trained.trainOnly,4);
  assert.equal(trained.firstEndpoints,0);
  assert.equal(report.cleanLaps,2);
  assert.equal(report.wheelSamples,4);
  assert.deepEqual(samples.map(s => [s.wheel,s.laps,s.rate]),[[0,3,2],[1,3,2],[2,3,2],[3,3,2]]);
  const [race] = await opportunities();
  assert.equal(race.blocksWithTwoPotentialAnchors,1);
  assert.equal(race.exits,2);
  assert.equal(race.linkedAnswers,2);
  await db.exec('UPDATE simhub_tyre_observations SET observed_at=received_at WHERE frame_sequence=261');
  assert.deepEqual((await replay()).report.rejected,{invalid_frame:4});
  await db.exec('UPDATE pitwall_learning.account_policy SET personal_fit_enabled=false');
  assert.deepEqual(await opportunities(),[]);
  assert.equal((await intake()).frames,0);
  assert.deepEqual((await db.exec(sql))[2].rows,[]);
});

const operator = source.replace(/\\if[^\n]*\n[\s\S]*?\\else/,'')
  .replace(/\\if[\s\S]*?\\endif/,'').replace(/^\\endif$/gm,'');
const aggregate = source.split('\\if')[0]+readFileSync(new URL('./audit.sql',import.meta.url),'utf8');

test('both private streams preserve masks and old fields; aggregate never infers a drop from a mask', async t => {
  const db = await fixture(t);
  await db.exec(`DELETE FROM simhub_tyre_observations WHERE device_id<>1 OR session_key<>'1';
    UPDATE simhub_tyre_observations SET raw=raw || '{"secret":"PRIVATE","pitEntry":{"wearPercent":{"fl":{"r":42}}}}'::jsonb;
    CREATE TEMP TABLE seed AS SELECT * FROM simhub_tyre_observations;
    TRUNCATE simhub_tyre_observations`);
  const full = {fl:{l:89,m:88,r:84,extra:'PRIVATE'},fr:{l:0,m:100,r:99.97},rl:{l:4,m:5,r:6},rr:{l:7,m:8,r:9}};
  const mask = {...full,fl:{l:89,m:88}};
  const malformed = {fl:{l:'89',m:false,r:{secret:'PRIVATE'}},fr:[1,2,3],rl:{l:-1,m:101,r:[]}};
  const sequence = [full,mask,full,{...full,fl:{...full.fl,r:83}},malformed,null];
  await db.query(`INSERT INTO simhub_tyre_observations
    SELECT device_id,session_key,received_at+i*interval '1 second',observed_at,i,driver_name,endurance_event_id,
      endurance_team_id,lap,on_pit_road,fuel_litres,set_fl,set_fr,set_rl,set_rr,
      (ARRAY[84,88,84,83,82,81])[i],wear_fr,wear_rl,wear_rr,trigger,sets_used,sets_available,
      raw || jsonb_build_object('wearPercent',v)
    FROM seed CROSS JOIN jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(v,i)`,[JSON.stringify(sequence)]);
  const empty = Array.from({length:4},()=>[null,null,null]);
  const zones = [[89,88,84],[0,100,99.97],[4,5,6],[7,8,9]];
  for (const query of [operator,sql]) {
    const [{json_build_object:block}] = (await db.exec(query))[2].rows;
    assert.doesNotMatch(JSON.stringify(block),/PRIVATE|pitEntry|shadowRaceV1/);
    assert.deepEqual(block.frames.map(f=>f.zones),[zones,[[89,88,null],...zones.slice(1)],zones,
      [[89,88,83],...zones.slice(1)],empty,empty]);
    assert.deepEqual(block.frames.map(f=>f.wear[0]),[84,88,84,83,82,81]);
    for (const f of block.frames) {
      assert.equal(f.evidence,null);
      assert.equal(f.setsUsed,1);
      assert.equal(f.setsAvailable,255);
      assert.deepEqual(f.sets,[1,1,1,1]);
    }
  }
  const audit = (await db.exec(aggregate))[2].rows[0].json_build_object;
  assert.equal(audit.opportunitiesByKind[0].roadDropFrames,1);
  assert.doesNotMatch(JSON.stringify(audit),/PRIVATE|zones|wearPercent|epoch|counterMs|zoneMs/);
  await db.exec(`UPDATE simhub_tyre_observations SET raw=jsonb_set(raw,'{wearPercent,fl,r}','83.95') WHERE frame_sequence=4`);
  assert.equal((await db.exec(aggregate))[2].rows[0].json_build_object.opportunitiesByKind[0].roadDropFrames,0);
  // An unbound frame remains a boundary even when the same proof returns.
  await db.exec(`UPDATE simhub_tyre_observations SET raw=raw-'shadowRaceV1' WHERE frame_sequence=2`);
  for (const query of [operator,sql]) {
    const blocks = (await db.exec(query))[2].rows;
    assert.deepEqual(blocks.map(row=>row.json_build_object.frames.map(f=>f.seq)).sort(),[[1],[3,4,5,6]]);
  }
});

test('compact device and owner UUIDs invalidate only evidence in both streams', async t => {
  const db = await fixture(t);
  const device = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const owner = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const good = {epoch:'aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaab',zoneMs:Array(12).fill(1),counterMs:Array(4).fill(1)};
  await db.exec(`DELETE FROM simhub_tyre_observations WHERE device_id<>1 OR session_key<>'1';
    DELETE FROM simhub_devices WHERE id<>1;
    DELETE FROM pitwall_learning.account_policy WHERE owner_user_id<>1;
    ALTER TABLE pitwall_learning.account_policy ALTER owner_user_id TYPE uuid USING '${owner}'::uuid;
    ALTER TABLE simhub_devices ALTER owner_user_id TYPE uuid USING '${owner}'::uuid,
      ALTER id TYPE uuid USING '${device}'::uuid;
    ALTER TABLE simhub_tyre_observations ALTER device_id TYPE uuid USING '${device}'::uuid;
    ALTER TABLE simhub_tyre_stop_anchors ALTER device_id TYPE uuid USING '${device}'::uuid;
    UPDATE simhub_lap_summaries SET device_id='${device}' WHERE device_id='1';
    UPDATE simhub_tyre_observations SET raw=jsonb_set(raw,'{shadowRaceV1,owner}',to_jsonb('${owner}'::uuid))`);
  const projections = [];
  for (const id of [null,device,owner]) {
    const evidence = id ? {...good,epoch:id.replaceAll('-','')} : good;
    await db.query(`UPDATE simhub_tyre_observations SET raw=jsonb_set(raw,'{wearEvidenceV1}',$1::jsonb)`,[JSON.stringify(evidence)]);
    for (const query of [operator,sql]) {
      const rows = (await db.exec(query))[2].rows;
      assert.equal(rows.length,1);
      const {frames} = rows[0].json_build_object;
      assert.equal(frames.length,1);
      projections.push(frames[0]);
    }
    const audit = (await db.exec(aggregate))[2].rows[0].json_build_object;
    assert.equal(audit.opportunitiesByKind.length,1);
    assert.doesNotMatch(JSON.stringify(audit),/epoch|zoneMs|counterMs|aaaaaaaa|bbbbbbbb/);
  }
  const frame = projections[0];
  assert.deepEqual(frame.evidence,good);
  const rejected = {...frame,evidence:null};
  assert.deepEqual(projections,[frame,frame,rejected,rejected,rejected,rejected]);
});

test('evidence is an exact, bounded frame-local allowlist, not raw or snapshot time', async t => {
  const db = await fixture(t);
  const at = Date.parse('2026-01-01T00:00:00Z');
  const good = {epoch:'0123456789abcdef'.repeat(2),zoneMs:[null,...Array(11).fill(at+25)],counterMs:[at,1,null,at-1]};
  const bad = [null,1,[],{},'PRIVATE',{...good,extra:'PRIVATE'},{...good,epoch:good.epoch.toUpperCase()},
    {...good,epoch:'a'.repeat(31)},{...good,epoch:1},{...good,zoneMs:[]},{...good,counterMs:{}},
    {...good,zoneMs:null},{...good,counterMs:[1,2,3,4,5]},{epoch:good.epoch,zoneMs:good.zoneMs}];
  for (const key of ['zoneMs','counterMs']) for (const value of [0,-1,1.1,'1',true,[],{secret:'PRIVATE'},at+26,1e100]) {
    bad.push({...good,[key]:[...good[key].slice(0,-1),value]});
  }
  await db.exec(`DELETE FROM simhub_tyre_observations WHERE device_id<>1 OR session_key<>'1';
    UPDATE simhub_tyre_observations SET raw=jsonb_set(raw,'{shadowRaceV1,capturedAt}','"2026-01-01T00:00:00Z"');
    CREATE TEMP TABLE seed AS SELECT * FROM simhub_tyre_observations;
    TRUNCATE simhub_tyre_observations`);
  await db.query(`INSERT INTO simhub_tyre_observations
    SELECT device_id,session_key,received_at+i*interval '1 second',observed_at,i,driver_name,endurance_event_id,
      endurance_team_id,lap,on_pit_road,fuel_litres,set_fl,set_fr,set_rl,set_rr,wear_fl,wear_fr,wear_rl,wear_rr,
      trigger,null,null,raw || jsonb_build_object('wearEvidenceV1',v)
    FROM seed CROSS JOIN jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(v,i)`,[JSON.stringify([good,...bad,good])]);
  for (const query of [operator,sql]) {
    const blocks = (await db.exec(query))[2].rows;
    assert.equal(blocks.length,1);
    assert.doesNotMatch(JSON.stringify(blocks),/PRIVATE/);
    const {frames} = blocks[0].json_build_object;
    assert.deepEqual(frames.map(f=>f.evidence),[good,...bad.map(()=>null),good]);
    assert.ok(frames.every(f=>f.at===at && f.setsUsed===null && f.setsAvailable===null));
  }
  assert.doesNotMatch(JSON.stringify((await db.exec(aggregate))[2].rows),/PRIVATE|epoch|0123456789abcdef|zoneMs|counterMs/);
});
