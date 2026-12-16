// node --test supabase/tests/pitwall-self-owner.test.mjs (disposable, offline)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const sql = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const baseline = sql('migrations/20261110231000_pitwall_pace_storage.sql');
const file = '20261216143700_pitwall_self_owner.sql';
const signature = 'public.get_pitwall_data(uuid,uuid)';
const [event, team, run, owner, member, manager, outsider] = Array.from({ length: 7 },
  (_, i) => `00000000-0000-4000-8000-00000000000${i}`);

// Only dependencies of the two actual migration functions are fixtures.
const fixture = `
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function is_endurance_manager(uuid) returns boolean language sql as
    $$ select $1 = '${manager}'::uuid $$;
  create function pitwall_opponent_trends_v1(uuid) returns jsonb language sql as $$ select '{}'::jsonb $$;
  create function pitwall_tyre_estimate_v1(uuid,uuid,uuid) returns jsonb language sql as $$ select null::jsonb $$;
  create function pitwall_pit_loss_v1(uuid,uuid,uuid) returns jsonb language sql as $$ select null::jsonb $$;
  create table endurance_team_members(team_id uuid, user_id uuid);
  create table endurance_teams(id uuid, event_id uuid, name text, car_id text, car_number text);
  create table endurance_events(id uuid, status text);
  create table endurance_race_runs(id uuid, event_id uuid, team_id uuid, run_kind text, status text, started_at timestamptz);
  create table simhub_telemetry_latest(endurance_event_id uuid, endurance_team_id uuid, race_run_id uuid,
    owner_user_id uuid, received_at timestamptz, current_driver_id text, v3_normalized jsonb,
    telemetry jsonb, current_driver_name text, car_id text, car_name text, track_name text, track_config text, driver_id text);
  create table endurance_strategy_latest(team_id uuid, event_id uuid, race_run_id uuid, updated_at timestamptz);
  create table endurance_telemetry_events(team_id uuid, event_id uuid, race_run_id uuid, captured_at timestamptz,
    event_type text, event_key text, lap int, completed_laps int, fuel_litres numeric, fuel_per_lap_litres numeric,
    fuel_added_est_litres numeric, laps_remaining_est numeric, driver_id text, in_pit_lane boolean,
    incidents int, flag text, stint_elapsed_s numeric, session_time_s numeric, lap_time_from_deltas_s numeric);
  create table endurance_stints(team_id uuid, event_id uuid, id uuid, driver_id uuid, original_start_at timestamptz,
    original_end_at timestamptz, actual_start_at timestamptz, actual_end_at timestamptz, expected_laps int,
    fuel_litres numeric, tyre_change boolean, double_stint boolean, status text, notes text);
  create table endurance_strategy_lap_samples(team_id uuid, event_id uuid, race_run_id uuid, completed_laps int,
    lap_time_seconds numeric, fuel_end_litres numeric, wear_fl numeric, wear_fr numeric, wear_rl numeric,
    wear_rr numeric, captured_at timestamptz, fuel_used_litres numeric, valid_fuel_sample boolean);
  create table endurance_pace_entries(event_id uuid, user_id uuid, average_lap_seconds numeric,
    best_lap_seconds numeric, valid_laps int, source text);
  insert into endurance_team_members values ('${team}','${owner}'), ('${team}','${member}');
  insert into endurance_teams values ('${team}','${event}','Test','GT','1');
  insert into endurance_events values ('${event}','live');
  insert into endurance_race_runs values ('${run}','${event}','${team}','race','active',now());
  insert into simhub_telemetry_latest values
    ('${event}','${team}','${run}','${member}',now()-interval '1 minute','old','{}'),
    ('${event}','${team}','${run}','${owner}',now(),'current','{"paceCapture":{},"identity":{"trackId":123}}');
`;

test('Endurance exposes only the selected frame owner to that owner', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const catalog = async () => (await db.query(`select oid, proowner, proacl::text, pg_get_functiondef(oid) as def
    from pg_proc where oid = '${signature}'::regprocedure`)).rows[0];
  const read = user => db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    return (await tx.query('select public.get_pitwall_data($1,$2) as data', [event, team])).rows[0].data;
  });
  await db.exec(fixture);
  for (const name of ['simhub_pace_project_v1', 'get_pitwall_data']) {
    const start = baseline.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
    const end = baseline.indexOf('\n\n', baseline.indexOf('\nEND;\n$', start));
    await db.exec(baseline.slice(start, end));
  }
  await db.exec(baseline.split('\n').filter(line => line.includes(`ON FUNCTION ${signature}`)).join('\n'));
  const before = await catalog();
  const original = await read(owner);
  assert.equal(original.context.status, 'live');
  assert.equal(original.telemetry.current_driver_id, 'current');
  assert.deepEqual(original.v3_normalized, { identity: { trackId: 123 } });
  assert.equal(Object.hasOwn(original.telemetry, 'owner_user_id'), false);
  const up = sql(`migrations/${file}`);
  const down = sql(`rollbacks/${file}`);
  const checkDrift = async migration => {
    const saved = await catalog();
    await db.exec(saved.def.replace('STABLE SECURITY DEFINER', 'VOLATILE SECURITY DEFINER'));
    const changed = await catalog();
    await assert.rejects(db.exec(migration), /definition drift/);
    assert.deepEqual(await catalog(), changed);
    await db.exec(saved.def);
  };
  await checkDrift(up);
  await db.exec(up);
  const after = await catalog();
  assert.deepEqual(after, { ...before, def: after.def });
  await db.exec(up);
  assert.deepEqual(await catalog(), after);
  for (const [user, expected, access] of [
    [owner, owner, 'team_member'], [member, null, 'team_member'], [manager, null, 'staff'],
  ]) {
    assert.deepEqual(await read(user), {
      ...original, access, telemetry: { ...original.telemetry, owner_user_id: expected },
    });
  }
  for (const user of [outsider, '']) await assert.rejects(read(user), { code: '42501' });
  await checkDrift(down);
  await db.exec(down);
  assert.deepEqual(await catalog(), before);
  assert.deepEqual(await read(owner), original);
  await db.exec(down);
  assert.deepEqual(await catalog(), before);
});
