// Offline: node --test supabase/tests/20261217110000_api_reliability.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const sql = dir => readFile(new URL(`../${dir}/20261217110000_api_reliability.sql`, import.meta.url), 'utf8');
const at = new Date(Date.now() - 60000).toISOString();
const check = { ok:true, ms:21.1, dnsMs:null, tlsMs:3, status:200, error:null };
const snapshot = {
  at, lan:check, public:{ ...check, ok:false, status:null, error:'timeout' }, tunnel:4, replica:null, external:null,
  windows:[{ days:7, source:'public', samples:5, ok:0, p95Ms:null }],
  incidents:[{ start:at, end:null, source:'public', cause:'timeout' }],
  simhub:[{ endpoint:'simhub-ingest-v3', status:422, count:2 }, { endpoint:'simhub-diagnostic', status:429, count:8 }], simhubSince:at,
};

test('API reliability: disposable database', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const exec = s => db.exec(s);
  const one = async s => (await db.query(s)).rows[0];
  const publish = body => db.query('select public.publish_api_reliability(p_snapshot => $1::jsonb)', [JSON.stringify(body)]);
  const read = async () => (await one('select public.get_api_reliability() as result')).result;
  const denied = {code:'42501'};
  await exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create role pitwall_learning_worker;
    create schema auth; create type public.app_role as enum ('super_admin');
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
    create function public.can_manage_simhub() returns boolean language sql stable as $$select current_setting('test.manage',true)::boolean$$;
    create function public.has_role(uuid,public.app_role) returns boolean language sql stable as $$select $1=auth.uid() and $2='super_admin' and current_setting('test.super',true)::boolean$$;
    alter default privileges grant all on tables to anon,authenticated,service_role,pitwall_learning_worker;
    alter default privileges grant execute on functions to anon,authenticated,service_role,pitwall_learning_worker`);
  await exec(await sql('migrations'));
  await t.test('no direct grants; service writes only, authenticated reads through both gates only', async () => {
    assert.equal((await one(`select relrowsecurity from pg_class where oid='public.api_reliability_latest'::regclass`)).relrowsecurity, true);
    for (const role of ['anon','authenticated','service_role','pitwall_learning_worker']) {
      assert.deepEqual(await one(`select has_table_privilege('${role}','public.api_reliability_latest','select,insert,update,delete,truncate,references,trigger') direct,
        has_function_privilege('${role}','public.get_api_reliability()','execute') reader,
        has_function_privilege('${role}','public.publish_api_reliability(jsonb)','execute') writer`),
      {direct:false, reader:role==='authenticated', writer:role==='service_role'});
      await exec(`set role ${role}`);
      await assert.rejects(one('select * from public.api_reliability_latest'), denied);
      await assert.rejects(read(), denied);
      if (role !== 'service_role') await assert.rejects(publish(snapshot), denied);
      await exec('reset role');
    }
    await exec(`set role authenticated; set test.super='true'; set test.manage='true'`);
    await assert.rejects(read(), denied);
    await exec(`set test.uid='11111111-1111-4111-8111-111111111111'`);
    assert.equal(await read(), null);
    await assert.rejects(publish(snapshot), denied);
    await exec('reset role');
  });
  await t.test('latest only; delayed write cannot overwrite, retries safe, access rechecked', async () => {
    await exec('set role service_role');
    const earlier = {...snapshot, at:new Date(Date.parse(at)-30000).toISOString(), simhubSince:null,
      windows:[], incidents:[], simhub:[], external:check, tunnel:null, replica:0};
    await publish(earlier);
    await exec('reset role; set role authenticated');
    assert.deepEqual(await read(), earlier);
    await exec('reset role; set role service_role');
    await publish(snapshot);
    await publish(snapshot);
    await publish(earlier);
    await exec('reset role');
    assert.equal((await one('select count(*)::int n from public.api_reliability_latest')).n,1);
    await exec('set role authenticated');
    assert.deepEqual(await read(),snapshot);
    for (const gate of ['super','manage']) {
      await exec(`set test.${gate}='false'`);
      await assert.rejects(read(), denied);
      await exec(`set test.${gate}='true'`);
    }
    await exec('reset role');
  });
  await t.test('closed shape, types, timestamps and limits; rejection keeps previous snapshot', async () => {
    await exec('set role service_role');
    const invalid = body => assert.rejects(publish(body), {code:'22023'});
    await assert.rejects(exec('select public.publish_api_reliability(null)'), {code:'22023'});
    for (const value of [null, [], 42, 'x']) await invalid(value);
    // Otherwise valid JSON with an oversized numeric representation.
    const oversized = JSON.stringify(snapshot).replace(/"(dnsMs|tlsMs|ms)":(null|3|21\.1)/g, `"$1":0.${'1'.repeat(12000)}`);
    assert.ok(oversized.length > 65536);
    await assert.rejects(db.query('select public.publish_api_reliability($1::jsonb)', [oversized]), {code:'22023'});
    for (const path of ['', 'lan','public','windows.0','incidents.0','simhub.0']) {
      const target = obj => path ? path.split('.').reduce((v,k) => v[k],obj) : obj;
      for (const key of [...Object.keys(target(snapshot)), 'token']) {
        const body = structuredClone(snapshot);
        if (key === 'token') target(body).token = 'private'; else delete target(body)[key];
        await invalid(body);
      }
    }
    for (const patch of [{at:'2026-02-31T12:00:00Z'}, {at:'2999-01-01T00:00:00Z'}, {simhubSince:'today'},
      {external:{}}, {lan:null}, {tunnel:-1}, {replica:'0'}, {windows:{}}, {incidents:null},
      {public:{...check, ok:1}}, {lan:{...check,ms:-1}}, {external:{...check,error:'secret'}},
      {incidents:Array(101).fill(snapshot.incidents[0])}, {simhub:Array(101).fill(snapshot.simhub[0])},
      {windows:Array(10).fill(snapshot.windows[0])}, {at:'a'.repeat(65537)}]) await invalid({...snapshot,...patch});
    for (const [field, patches] of Object.entries({
      windows:[{days:2},{samples:0},{ok:6},{source:'replica'},{p95Ms:'1'}],
      incidents:[{cause:'person@example.org'},{start:null},{end:'bad'},{source:'bad'}],
      simhub:[{endpoint:'?token=abc'},{status:42},{count:-1}],
    })) for (const patch of patches) await invalid({...snapshot,[field]:[{...snapshot[field][0],...patch}]});
    await exec('reset role; set role authenticated');
    assert.deepEqual(await read(), snapshot);
    await exec('reset role');
  });
  await exec(await sql('rollbacks'));
  assert.deepEqual(await one(`select to_regclass('public.api_reliability_latest') tbl,
    to_regprocedure('public.get_api_reliability()') reader,
    to_regprocedure('public.publish_api_reliability(jsonb)') writer,
    to_regprocedure('public.can_manage_simhub()') is not null retained`),
  {tbl:null,reader:null,writer:null,retained:true});
});
