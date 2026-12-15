// Standalone in-memory PostgreSQL regression. Does not connect to any server.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const db = new PGlite();
const file = (path) => readFileSync(new URL(`../../supabase/${path}`, import.meta.url), "utf8");
const migration = "20261215223905_pitwall_learning_recent_personal_source.sql";
const old = file(`rollbacks/${migration}`);
const fix = file(`migrations/${migration}`);
const fleet = file("migrations/20261122134500_pitwall_learning_fleet_eligibility.sql");
const versionCheck = fleet.slice(fleet.indexOf("CREATE FUNCTION pitwall_learning.connector_supports"), fleet.indexOf("REVOKE ALL ON FUNCTION pitwall_learning.connector_supports"));
const scalar = async sql => (await db.query(sql)).rows[0].value;
const provision = () => scalar("select pitwall_learning.fuel_worker_provision(100) as value");
try {
  await db.exec(`
    create schema pitwall_learning; create schema auth;
    create role pitwall_learning_worker; create role authenticated;
    create table auth.users(id uuid primary key);
    create table pitwall_learning.runtime_settings(id int, capture_enabled boolean, automatic_personal_enrollment boolean, observation_enabled boolean, fuel_collection_started_at timestamptz);
    insert into pitwall_learning.runtime_settings values(1,true,true,true,now()-interval '2 days');
    create function pitwall_learning.fuel_worker_allowed() returns boolean language sql as $$ select current_setting('role')='pitwall_learning_worker' $$;
    ${versionCheck}
    create table pitwall_learning.account_policy(owner_user_id uuid primary key, capture_enabled boolean, personal_fit_enabled boolean, serving_enabled boolean, pooling_enabled boolean default true, policy_version int default 1, check(not pooling_enabled or policy_version>=2));
    create table public.simhub_devices(id uuid, owner_user_id uuid, device_status text, device_role text, endurance_event_id uuid, endurance_team_id uuid, revoked_at timestamptz, expires_at timestamptz, last_seen_at timestamptz, paired_at timestamptz, updated_at timestamptz, last_session_id text, last_sequence bigint);
    alter table public.simhub_devices add column race_id uuid, add column team_id uuid;
    create table public.simhub_device_health(device_id uuid,connector_version text);
    create table public.simhub_telemetry_latest(device_id uuid,owner_user_id uuid,session_id text,sequence bigint,received_at timestamptz,connector_version text,v3_normalized jsonb);
    insert into auth.users values(gen_random_uuid());
    insert into public.simhub_devices select gen_random_uuid(),id,'inactive',null,null,null,null,null,now(),now()-interval '1 day',now(),'session',123 from auth.users;
    insert into public.simhub_device_health select id,'0.7.6.9' from public.simhub_devices;
    insert into public.simhub_telemetry_latest select id,owner_user_id,last_session_id,last_sequence,last_seen_at,'0.7.6.9','{"observationPolicyRequested":true}' from public.simhub_devices;
    ${old.slice(old.indexOf("CREATE OR REPLACE FUNCTION"))}
    revoke all on function pitwall_learning.fuel_worker_provision(integer) from public;
    grant usage on schema pitwall_learning to pitwall_learning_worker, authenticated;
    grant execute on function pitwall_learning.fuel_worker_provision(integer) to pitwall_learning_worker;
  `);
  const definition = () => scalar("select pg_get_functiondef('pitwall_learning.fuel_worker_provision(integer)'::regprocedure) as value");
  const baseline = await definition();
  const check = async (change, expected) => {
    await db.exec(`begin; ${change}; set local role pitwall_learning_worker;`);
    assert.equal(await provision(), expected, change);
    assert.equal(await provision(), 0);
    await db.exec("reset role");
    if (expected) assert.equal(await scalar("select capture_enabled and serving_enabled and personal_fit_enabled and policy_version=1 and not pooling_enabled as value from pitwall_learning.account_policy"), true);
    if (change.startsWith("insert")) assert.equal(await scalar("select not capture_enabled and policy_version=2 as value from pitwall_learning.account_policy"), true);
    await db.exec("rollback");
  };
  await check("select 1", 0);
  await db.exec(fix);
  assert.equal(await scalar("select has_function_privilege('authenticated','pitwall_learning.fuel_worker_provision(integer)','execute') as value"),false);
  await check("select 1", 1);
  await check("delete from simhub_telemetry_latest; update simhub_devices set device_status='active_binding'", 1);
  for (const change of [
    "delete from simhub_telemetry_latest", "delete from simhub_device_health",
    "update simhub_devices set team_id=gen_random_uuid()", "update simhub_devices set race_id=gen_random_uuid()",
    "update simhub_devices set expires_at=now()+interval '1 hour'",
    "update simhub_devices set revoked_at=now()", "update simhub_devices set expires_at=now()",
    "update simhub_devices set device_status='revoked'", "update simhub_devices set paired_at=now()+interval '1 hour'",
    "update simhub_devices set last_seen_at=now()-interval '6 minutes',updated_at=now()-interval '6 minutes'; update simhub_telemetry_latest set received_at=now()-interval '6 minutes'",
    "update simhub_telemetry_latest set owner_user_id=gen_random_uuid()", "update simhub_telemetry_latest set session_id='other'",
    "update simhub_telemetry_latest set sequence=122", "update simhub_telemetry_latest set v3_normalized='{}'",
    "update simhub_device_health set connector_version='0.7.6.2'; update simhub_telemetry_latest set connector_version='0.7.6.2'",
    "update pitwall_learning.runtime_settings set automatic_personal_enrollment=false",
    "update pitwall_learning.runtime_settings set observation_enabled=false",
    "insert into pitwall_learning.account_policy select id,false,false,false,false,2 from auth.users",
  ]) await check(change, 0);
  await db.exec(old);
  assert.equal(await definition(), baseline);
  await check("select 1", 0);
  console.log("PASS personal source, worker privileges, rejection controls, idempotency and rollback");
} finally { await db.close(); }
