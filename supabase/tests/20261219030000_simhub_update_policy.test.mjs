import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPolicyFixture } from './simhubUpdateFixture.mjs';

const sql = path => readFile(new URL(`../${path}.sql`, import.meta.url), 'utf8');
const name = '20261219030000_simhub_update_policy';

test('isolated policy migration, grants, authenticated device lookup and rollback', async t => {
  const { db, user, admin, held, sibling, other } = await createPolicyFixture();
  t.after(() => db.close());
  const exec = s => db.exec(s);
  const rows = async s => (await db.query(s)).rows;
  const one = async s => (await rows(s))[0];
  const migration = await sql(`migrations/${name}`);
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
  const fleet = 'SELECT * FROM public.get_simhub_update_fleet()';
  const get = 'SELECT public.get_simhub_update_admin() AS policy';
  const set = `SELECT public.set_simhub_update_admin('0.4.2.2','0.4.10.0') AS policy`;
  const clear = `SELECT public.set_simhub_update_hold('${held}',null)`;
  const deny = s => assert.rejects(exec(s), {code:'42501'});
  await deny(status);
  await deny(fleet);
  await exec(`SET test.uid='${user}'`);
  await deny(fleet); // NULL management predicate
  await exec('SET test.manage=false');
  await deny(fleet);
  await deny('SELECT * FROM simhub_updates.device_status');
  assert.deepEqual((await rows(status)).map(x => x.device_id).sort(), [held,sibling].sort());
  await exec(`SET test.uid='${user}'; SET test.manage=true`);
  for (const s of [get,set,clear,'SELECT * FROM public.simhub_ingest_devices']) await deny(s);
  const own = await rows(status);
  assert.equal(own.length,2);
  assert.deepEqual(own.find(x => x.device_id === held), {device_id:held, installed:'0.4.2.1',minimum:'0.4.2.2',recommended:null,required:true,available:false});
  assert.equal(own.find(x => x.device_id === sibling).required,false);
  await exec(`SET test.uid='${admin}'; SET test.manage=false`);
  await deny(fleet);
  await deny(set);
  await exec('SET test.manage=true');
  const devices = await rows(fleet);
  assert.deepEqual(devices.map(x => x.device_id).sort(), [held,sibling,other].sort());
  for (const row of own) assert.deepEqual(devices.find(x => x.device_id === row.device_id),row);
  assert.deepEqual((await rows(status)).map(x => x.device_id),[other]);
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
  await exec(`SET test.uid='${admin}'`);
  assert.deepEqual((await rows(fleet)).find(x => x.device_id === held),updated);
  await exec('RESET ROLE');
  const undo = await sql(`rollbacks/${name}`);
  await exec(undo);
  assert.equal((await one(`SELECT to_regclass('simhub_updates.device_status') AS v`)).v,null);
  assert.equal((await one(`SELECT to_regclass('public.simhub_ingest_devices') AS v`)).v,null);
  assert.equal((await one(`SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE '%simhub_update_%'`)).n,0);
  assert.equal((await one('SELECT count(*)::int AS n FROM public.simhub_devices')).n,5);
  assert.equal((await one('SELECT device_id FROM simhub_updates.holds')).device_id,held);
  await exec('BEGIN;'+migration.slice(migration.indexOf('CREATE VIEW public.simhub_ingest_devices')));
  assert.equal((await one(`SELECT minimum FROM public.simhub_ingest_devices WHERE id='${held}'`)).minimum,'0.4.2.2');
});
