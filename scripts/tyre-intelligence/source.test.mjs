import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

test('private SQL applies independent source and prediction limits before building blocks', async t => {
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
  // Resolve psql's worker branch, leaving both SQL statements intact.
  const sql = readFileSync(new URL('./source.sql',import.meta.url),'utf8')
    .replace(/\\else[\s\S]*?\\endif/,'').replace(/^\\.*$/gm,'');
  const results = await db.exec(sql);
  const blocks = results[2].rows.map(({json_build_object:b})=>[b.trackId,b.predictionDays]).sort();
  assert.deepEqual(blocks,[[1,7],[2,30],[2,30]]);
});
