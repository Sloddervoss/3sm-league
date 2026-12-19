import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const sql = path => readFile(new URL(`../${path}.sql`, import.meta.url), 'utf8');
const name = '20261219030000_simhub_update_policy';

test('isolated policy migration, grants, authenticated device lookup and rollback', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const exec = s => db.exec(s);
  const rows = async s => (await db.query(s)).rows;
  const one = async s => (await rows(s))[0];
  const [user, admin, held, sibling, other] = Array.from({ length: 5 }, () => randomUUID());
  await exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE pitwall_learning_worker;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,authenticated,service_role,pitwall_learning_worker;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon,authenticated,service_role,pitwall_learning_worker;
    CREATE SCHEMA auth;
    CREATE TYPE public.app_role AS ENUM ('super_admin');
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT current_setting('test.uid',true)::uuid$$;
    CREATE FUNCTION public.has_role(uuid,public.app_role) RETURNS boolean LANGUAGE sql AS $$SELECT $1='${admin}'::uuid$$;
    CREATE FUNCTION public.can_manage_simhub() RETURNS boolean LANGUAGE sql AS $$SELECT current_setting('test.manage',true)::boolean$$;
    CREATE TABLE public.simhub_devices(id uuid PRIMARY KEY,owner_user_id uuid,token_hash text UNIQUE,
      race_id uuid, team_id uuid, endurance_event_id uuid, endurance_team_id uuid, device_status text,
      device_role text, revoked_at timestamptz, connector_id text, device_name text, expires_at timestamptz);
    CREATE TABLE public.simhub_device_health(device_id uuid PRIMARY KEY, connector_version text, received_at timestamptz DEFAULT now());
    CREATE TABLE public.simhub_telemetry_latest(LIKE public.simhub_device_health INCLUDING ALL);
    INSERT INTO public.simhub_devices(id,owner_user_id,token_hash) VALUES
      ('${held}','${user}',repeat('a',64)), ('${sibling}','${user}',repeat('b',64)), ('${other}','${admin}',repeat('c',64));
    INSERT INTO public.simhub_devices(id,owner_user_id,revoked_at) VALUES(gen_random_uuid(),'${user}',now());
    INSERT INTO public.simhub_devices(id,owner_user_id,expires_at) VALUES(gen_random_uuid(),'${user}',now()-interval '1 hour');
    INSERT INTO public.simhub_device_health(device_id,connector_version) VALUES ('${held}','0.4.2.1'), ('${sibling}','0.4.2.1');
  `);
  const migration = await sql(`migrations/${name}`);
  await exec(migration);
  const seed = await sql('ops/simhub_import_hold');
  const digest = createHash('sha256').update(held).digest('hex');
  await assert.rejects(exec(seed));
  await exec(`SET simhub.legacy_digest='${'0'.repeat(64)}'`);
  await assert.rejects(exec(seed));
  await exec(`SET simhub.legacy_digest='${digest}'`);
  await exec(seed);
  await assert.rejects(exec(seed));
  for (const role of ['anon','authenticated','service_role','pitwall_learning_worker']) {
    const acl = await one(`SELECT has_table_privilege('${role}','public.simhub_ingest_devices','SELECT') AS lookup,
      has_table_privilege('${role}','simhub_updates.holds','UPDATE') AS edit,
      has_table_privilege('${role}','simhub_updates.policy','SELECT') AS read,
      (SELECT bool_and(has_function_privilege('${role}',oid,'EXECUTE')=${role === 'authenticated'})
         FROM pg_proc WHERE proname LIKE '%simhub_update_%') AS grants`);
    assert.deepEqual(acl, { lookup:role === 'service_role', edit:false, read:false, grants:true });
  }
  await exec('SET ROLE service_role');
  assert.deepEqual(await one(`SELECT minimum,health_version FROM public.simhub_ingest_devices WHERE token_hash=repeat('a',64)`),
    { minimum:'0.4.2.2', health_version:'0.4.2.1' });
  assert.equal((await one(`SELECT minimum FROM public.simhub_ingest_devices WHERE token_hash=repeat('b',64)`)).minimum, null);
  await exec('RESET ROLE; SET ROLE authenticated');
  const status = 'SELECT * FROM public.get_simhub_update_status()';
  const get = 'SELECT public.get_simhub_update_admin() AS policy';
  const set = `SELECT public.set_simhub_update_admin('0.4.2.2','0.4.10.0') AS policy`;
  const clear = `SELECT public.set_simhub_update_hold('${held}',null)`;
  const deny = s => assert.rejects(exec(s), {code:'42501'});
  await deny(status);
  await exec(`SET test.uid='${user}'; SET test.manage=true`);
  for (const s of [get,set,clear,'SELECT * FROM public.simhub_ingest_devices']) await deny(s);
  const own = await rows(status);
  assert.equal(own.length,2);
  assert.deepEqual(own.find(x => x.device_id === held), {device_id:held, installed:'0.4.2.1',minimum:'0.4.2.2',recommended:null,required:true,available:false});
  assert.equal(own.find(x => x.device_id === sibling).required,false);
  await exec(`SET test.uid='${admin}'; SET test.manage=false`);
  await deny(set);
  await exec('SET test.manage=true');
  assert.deepEqual((await one(get)).policy,{minimum:null,recommended:null});
  await assert.rejects(exec(`SELECT public.set_simhub_update_admin('bad',null)`),{code:'23514'});
  await assert.rejects(exec(`SELECT public.set_simhub_update_admin('0.4.10.0','0.4.2.1')`),{code:'23514'});
  assert.deepEqual((await one(set)).policy,{minimum:'0.4.2.2',recommended:'0.4.10.0'});
  assert.equal((await one(status)).required,true);
  await exec(clear);
  await exec(`SELECT public.set_simhub_update_hold('${held}','0.4.2.2');
    SELECT public.set_simhub_update_admin(null,'0.4.10.0'); RESET ROLE;
    INSERT INTO public.simhub_telemetry_latest(device_id,connector_version) VALUES ('${held}','0.4.2.2');
    SET ROLE authenticated; SET test.uid='${user}'`);
  const updated = (await rows(status)).find(x => x.device_id === held);
  assert.equal(updated.required,false);
  assert.equal(updated.available,true);
  assert.equal(updated.installed,'0.4.2.2');
  await exec('RESET ROLE');
  const undo = await sql(`rollbacks/${name}`);
  await exec(undo);
  assert.equal((await one(`SELECT to_regclass('public.simhub_ingest_devices') AS v`)).v,null);
  assert.equal((await one(`SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE '%simhub_update_%'`)).n,0);
  assert.equal((await one('SELECT count(*)::int AS n FROM public.simhub_devices')).n,5);
  assert.equal((await one('SELECT device_id FROM simhub_updates.holds')).device_id,held);
  await exec('BEGIN;'+migration.slice(migration.indexOf('CREATE VIEW public.simhub_ingest_devices')));
  assert.equal((await one(`SELECT minimum FROM public.simhub_ingest_devices WHERE id='${held}'`)).minimum,'0.4.2.2');
});
