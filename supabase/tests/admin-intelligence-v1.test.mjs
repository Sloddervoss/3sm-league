// Offline: node --test supabase/tests/admin-intelligence-v1.test.mjs
// Optional: pipe a fresh reporter snapshot to node supabase/tests/admin-intelligence-v1.test.mjs --reporter-stdin
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { json } from 'node:stream/consumers';
import { PGlite } from '@electric-sql/pglite';

const sql = path => readFile(new URL(`../${path}.sql`, import.meta.url), 'utf8');
const name = '20261216150000_admin_intelligence_v1';
const owner = '11111111-1111-4111-8111-111111111111';
const device = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const row = { car:'GT 3', trackId:42, kind:'race', blocks:3, cleanLaps:12, wheelSamples:4,
  rejected:{ timing:1 }, issued:2, scored:1, mae:0, baselineMae:5 };
const empty = { generatedAt:null, rows:[], pit:[] };
const stamp = (ago = 0) => new Date(Date.now() - ago).toISOString();

test('private dashboard migration, ACL and rollback', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const exec = s => db.exec(s);
  const one = async s => (await db.query(s)).rows[0];
  const generation = async () => (await one('select generation::text from pitwall_learning.intelligence_v1')).generation;
  const visible = ({generatedAt,rows},pit=[]) => ({generatedAt,rows,pit});
  const publish = body => db.query('select pitwall_learning.replace_intelligence_v1($1::jsonb)', [JSON.stringify(body)]);
  async function as(role, query) {
    await exec(`set role ${role}`);
    try { return await one(query); } finally { await exec('reset role'); }
  }
  const rpc = 'select public.admin_intelligence_v1() as result';
  const read = async () => (await as('authenticated',rpc)).result;
  await exec(`create role anon; create role authenticated; create role service_role; create role pitwall_learning_worker;
    create schema auth; create schema pitwall_learning;
    create type public.app_role as enum ('super_admin');
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
    create function public.can_manage_simhub() returns boolean language sql stable as $$select current_setting('test.manage',true)::boolean$$;
    create function public.has_role(uuid,public.app_role) returns boolean language sql stable as $$select $1=auth.uid() and $2='super_admin' and current_setting('test.super',true)::boolean$$;
    create table auth.users(id uuid primary key); insert into auth.users values ('${owner}');
    create table public.simhub_devices(id uuid primary key,owner_user_id uuid,revoked_at timestamptz,expires_at timestamptz);
    insert into public.simhub_devices values ('${device}','${owner}',null,null)`);
  const evidence = await sql('migrations/20261111163052_pitwall_learning_evidence');
  const obs = await sql('migrations/20261112134500_pitwall_learning_observation_capture');
  const pit = await sql('migrations/20261216143500_personal_pit_loss_v2');
  await exec(evidence.slice(evidence.indexOf('CREATE TABLE pitwall_learning.runtime_settings'),evidence.indexOf('CREATE TABLE pitwall_learning.capture_batches')));
  await exec(obs.match(/ALTER TABLE pitwall_learning.runtime_settings\s+ADD COLUMN observation_enabled[^;]+;/)[0]);
  await exec(pit.slice(pit.indexOf('CREATE VIEW pitwall_learning.pit_visit_grants'),pit.indexOf('CREATE FUNCTION pitwall_learning.guard_legacy')) +
    pit.slice(pit.indexOf('CREATE TABLE pitwall_learning.pit_loss_v2'),pit.indexOf('CREATE FUNCTION pitwall_learning.capture_pit_loss_v2')));
  await exec(`update pitwall_learning.runtime_settings set capture_enabled=true,shadow_enabled=true,worker_enabled=true,observation_enabled=true;
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,created_at,updated_at)
      values ('${owner}',true,true,true,now()-interval '1 year',now()-interval '1 year');
    alter default privileges grant execute on functions to anon,authenticated,service_role,pitwall_learning_worker;
    alter default privileges grant all on tables to anon,authenticated,service_role,pitwall_learning_worker;
    grant usage on schema pitwall_learning to anon,authenticated,service_role,pitwall_learning_worker`);
  const inventory = () => one(`select array(select oid from pg_trigger where not tgisinternal order by oid) triggers,
    array(select oid from pg_proc where proname like '%intelligence%' order by oid) funcs,
    array(select oid from pg_class where relnamespace='pitwall_learning'::regnamespace order by oid) objects`);
  const before = await inventory();
  await exec(await sql(`migrations/${name}`));
  await t.test('deny direct access even with explicit default grants; both gates required', async () => {
    assert.deepEqual(await one(`select p.prosecdef, p.proconfig, c.relrowsecurity from pg_proc p, pg_class c
      where p.oid='public.admin_intelligence_v1()'::regprocedure and c.oid='pitwall_learning.intelligence_v1'::regclass`),
    {prosecdef:true,proconfig:['search_path=pg_catalog, pg_temp'],relrowsecurity:true});
    for (const role of ['anon','authenticated','service_role','pitwall_learning_worker']) {
      assert.deepEqual(await one(`select has_function_privilege('${role}','public.admin_intelligence_v1()','execute') reader,
        has_function_privilege('${role}','pitwall_learning.replace_intelligence_v1(jsonb)','execute') writer,
        has_table_privilege('${role}','pitwall_learning.intelligence_v1','select,insert,update,delete,truncate') direct`),
      { reader:role==='authenticated', writer:false, direct:false });
      for (const q of [rpc,'select * from pitwall_learning.intelligence_v1',"select pitwall_learning.replace_intelligence_v1('{}')"])
        await assert.rejects(as(role,q),{code:'42501'});
    }
    for (const settings of [`set test.uid='${owner}'; set test.manage=true`, 'set test.super=false',
      'set test.super=true; set test.manage=false', "set test.manage=true; set test.uid='' "]) {
      await exec(settings); await assert.rejects(read(),{code:'42501'});
    }
    await exec(`set test.uid='${owner}'`);
    assert.deepEqual(await read(),empty);
  });
  if (process.argv.includes('--reporter-stdin')) {
    try {
      const report = await json(process.stdin);
      // The reporter used a different database. Validate before mapping its fence.
      if (report.generation !== null) {
        assert.equal(typeof report.generation,'string');
        assert.match(report.generation,/^(0|[1-9][0-9]*)$/);
        assert.ok(BigInt(report.generation) <= 9223372036854775807n);
        report.generation = await generation();
      }
      await publish(report);
      assert.deepEqual(await read(),visible(report));
    } catch { assert.fail('reporter snapshot rejected or round trip failed'); }
    await exec('update pitwall_learning.intelligence_v1 set generated_at=null, rows_json=\'[]\'');
  }
  await t.test('strict atomic replacement, replay and expiry', async () => {
    assert.equal(await generation(),'0');
    const first = {generatedAt:stamp(5000),generation:'0',rows:[row]};
    await publish(first);
    const valid = {...first,generatedAt:stamp(2000)};
    for (const bad of [null,{},first,{...first,generatedAt:stamp(6000)}, {...valid,extra:1}, {...valid,rows:{}},
      ...[undefined,null,0,'00','-1','1',false,{},[]].map(generation=>({...valid,generation})),
      {...valid,rows:[],generation:undefined}, {...valid,rows:[],generation:'1'},
      ...[null,stamp(901000),stamp(-60000),stamp().replace('Z','+00:00')].map(generatedAt=>({...valid,generatedAt})),
      {...valid,rows:[row,row]}, {...valid,rows:Array.from({length:1001},(_,trackId)=>({...row,trackId:trackId+1}))},
      ...[...Object.keys(row).flatMap(key=>[{[key]:undefined},{[key]:null}]),{userId:'hidden'},{kind:'test'},
        {car:' GT'},{car:'☃'},{car:42},{car:'a'.repeat(81)},{trackId:0},{trackId:'42'},{blocks:1.5},{cleanLaps:-1},
        {wheelSamples:2147483648},{rejected:{raw:0}},{rejected:{timing:'0'}},{rejected:[]},{scored:3},
        {scored:0},{mae:5.1},{baselineMae:-1},{mae:'1'}].map(change=>({...valid,rows:[{...row,...change}]}))])
      await assert.rejects(publish(bad),{code:'22023'});
    assert.deepEqual(await read(),visible(first));
    const cleared = {generatedAt:stamp(3500),generation:null,rows:[]};
    await publish(cleared);
    assert.deepEqual(await read(),visible(cleared));
    const next = {...valid,rows:[{...row,kind:'offline testing',rejected:{},scored:0,mae:null,baselineMae:null}]};
    await publish(next);
    assert.deepEqual(await read(),visible(next));
    await exec("update pitwall_learning.intelligence_v1 set generated_at=now()-interval '16 minutes'");
    const stale = await read();
    assert.ok(Date.parse(stale.generatedAt)<Date.now()-900000);
    assert.deepEqual(stale.rows,[]);
  });
  await t.test('current v2 evidence only and fail-closed consent changes', async () => {
    await exec(`insert into pitwall_learning.pit_loss_v2(owner_user_id,device_id,policy_version,driver,car,track_id,race,received_at,entry_pct,exit_pct,lane_seconds,standing_seconds,stretch_seconds)
      select '${owner}','${device}',case when i=3 then 2 else 1 end,'pilot',case when i=4 then '<unsafe>' else 'GT 3' end,42,i::text,
      now()-case when i=5 then interval '181 days' else interval '0 days' end,.9,.1,42,12,case when i=1 then 10 end from generate_series(1,5) i`);
    const report = {generatedAt:stamp(),generation:await generation(),rows:[row]};
    await publish(report);
    assert.deepEqual(await read(),visible(report,[{car:'GT 3',trackId:42,visits:2,paired:1}]));
    // A publisher reading during a long consent transaction can have a cut
    // later than the UPDATE, but earlier than visibility of that revocation.
    await exec('begin; set constraints all immediate; update pitwall_learning.account_policy set personal_fit_enabled=false');
    await new Promise(resolve=>setTimeout(resolve,10));
    const inFlight = {...report,generatedAt:stamp()};
    await new Promise(resolve=>setTimeout(resolve,10));
    await exec('commit');
    assert.equal(await generation(),'1');
    assert.equal((await one(`select '${inFlight.generatedAt}'::timestamptz > invalidated_at as newer from pitwall_learning.intelligence_v1`)).newer,true);
    await assert.rejects(publish(inFlight),{code:'22023'});
    assert.deepEqual(await read(),empty);
    await exec('update pitwall_learning.account_policy set personal_fit_enabled=true');
    assert.deepEqual((await read()).rows,[]);
    await assert.rejects(publish({...report,generation:await generation(),generatedAt:stamp(1000)}));
    await exec("update public.simhub_devices set expires_at=now()+interval '200 ms'");
    await new Promise(resolve=>setTimeout(resolve,10));
    await publish({...report,generation:await generation(),generatedAt:stamp()});
    assert.deepEqual((await read()).rows,[row]);
    await new Promise(resolve=>setTimeout(resolve,220));
    assert.deepEqual(await read(),empty);
    await exec('update public.simhub_devices set expires_at=null');
    for (const change of ['update pitwall_learning.runtime_settings set worker_enabled=false',
      'update public.simhub_devices set revoked_at=now()', 'delete from pitwall_learning.runtime_settings']) {
      await exec('update pitwall_learning.runtime_settings set worker_enabled=true; update public.simhub_devices set revoked_at=null');
      await new Promise(resolve=>setTimeout(resolve,5));
      const current = {...report,generation:await generation(),generatedAt:stamp()};
      await publish(current);
      await exec(change);
      assert.notEqual(await generation(),current.generation);
      assert.deepEqual((await read()).rows,[]);
    }
  });
  await exec(await sql(`rollbacks/${name}`));
  assert.deepEqual(await inventory(),before);
  assert.deepEqual(await one('select count(*)::int as retained from pitwall_learning.pit_loss_v2'),{retained:5});
  await exec('select * from pitwall_learning.pit_visit_grants');
});
