// Offline schema-only clone; no credentials, uploads or host connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { createRoles, loadProductionClone } from './support/production-clone.mjs';

const sql = name => readFileSync(new URL(`../${name}.sql`, import.meta.url), 'utf8');
const name = '20261219163000_pit_visit_v1';
const owner = '11111111-1111-4111-8111-111111111111';
const device = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const token = 'a'.repeat(64);
const stamp = ms => new Date(ms).toISOString().replace('Z','456Z');

test('closed visit storage receipts', async t => {
  let db = await PGlite.create();
  t.after(() => db.close());
  const exec = s => db.exec(s);
  const one = async (q,args=[]) => (await db.query(q,args)).rows[0];
  const role = async (r,q,args) => {
    await exec(`set role ${r}`);
    try { return (await one(q,args)).v; } finally { await exec('reset role'); }
  };
  const grant = (hash=token,r='service_role') => role(r,'select public.simhub_pit_visit_grant_v1($1) v',[hash]);
  const store = (body,hash=token,r='service_role') => role(r,'select public.simhub_store_pit_visit_v1($1,$2) v',[hash,JSON.stringify(body)]);
  const read = () => role('authenticated',"select public.pitwall_pit_loss_learned_v2('GT',42,'Pilot') v");
  const rows = async () => (await db.query('select * from pitwall_learning.pit_loss_v2 order by id')).rows;
  await createRoles(db);
  await loadProductionClone(db,new URL('./fixtures/simhub-production-schema-20261121.sql.gz',import.meta.url));
  for (const migration of [
    '20261121121000_personal_pit_visits','20261121122000_persist_pace_identity_guard',
    '20261125090000_pitwall_learning_pit_visits','20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read','20261125101500_pitwall_circuit_prior',
    '20261125113000_pitwall_learning_race_only','20261216143500_personal_pit_loss_v2',
    '20261219022000_personal_pit_loss_source',
  ]) await exec(sql(`migrations/${migration}`));
  const admin = sql('migrations/20261216150000_admin_intelligence_v1');
  await exec('create role pitwall_learning_worker');
  await exec(admin);
  await exec(sql('migrations/20261219030000_simhub_update_policy'));
  const now = Date.now();
  const policyUpdatedAt = stamp(now-3*86400000);
  const session = `set request.jwt.claim.role='service_role'; set request.jwt.claim.sub='${owner}';`;
  await exec(`insert into auth.users(id) values ('${owner}');
    insert into public.races(id,name,track,race_date) values ('${owner}','Test','Test',now());
    insert into public.teams(id,name) values ('${owner}','Test');
    insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      values ('${device}','${owner}','${token}','test','Replay','active_unbound');
    insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled) values (1,true,true);
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled,updated_at)
      values ('${owner}',true,true,true,false,'${policyUpdatedAt}');
    create role indirect;
    alter default privileges grant execute on functions to anon,authenticated,service_role,indirect;
    alter default privileges grant all on tables to anon,authenticated,service_role,indirect;
    ${session}`);
  const visit = (n,ms=now-120000) => ({
    visitUid:`18a9a9ee-1b7c-4c7f-8d21-${String(n).padStart(12,'0')}`,revision:1,
    transportSessionId:'simhub-0123456789abcdef0123456789abcdef',observedSessionId:'sim-sub12345-s2',
    segmentId:'seg-0123456789ab',currentDriverId:'Pilot',carId:'GT',trackId:42,trackConfig:null,playerCarIdx:1,
    connectorVersion:'0.8.0.0',policyVersion:1,policyUpdatedAt,sessionType:'Race',sessionState:'racing',
    isInCar:true,isStartSequence:false,
    entry:{capturedAt:stamp(ms-50000),sessionTimeSeconds:591,lapDistancePct:.905,onPitRoad:true},
    exit:{capturedAt:stamp(ms),sessionTimeSeconds:641,lapDistancePct:.065,onPitRoad:false},
    laneSeconds:50,standingSeconds:10,stretchSeconds:16,jumped:false,skipped:null,
  });
  const first = visit(1);
  const ack = (v,result='inserted') => ({stored:true,visitUid:v.visitUid,revision:1,result});
  await exec(sql(`migrations/${name}`));
  assert.deepEqual(await grant(),{deviceId:device,ownerUserId:owner,policyVersion:1,policyUpdatedAt});
  assert.deepEqual(await store(first),ack(first));
  assert.deepEqual(await store(first),ack(first,'duplicate'));
  assert.equal((await rows()).length,1);
  await t.test('service ACL and JWT are independently required',async () => {
    for (const r of ['anon','authenticated','indirect']) {
      await assert.rejects(grant(token,r),{code:'42501'});
      await assert.rejects(store(first,token,r),{code:'42501'});
    }
    await exec("set request.jwt.claim.role='authenticated'");
    await assert.rejects(grant(),{code:'42501'});
    await assert.rejects(store(first),{code:'42501'});
    await exec(session);
    for (const hash of [null,'','a'.repeat(63),token.toUpperCase(),'b'.repeat(64)]) {
      assert.equal(await grant(hash),null);
      assert.deepEqual(await store(first,hash),{error:'invalid_device'});
    }
    for (const r of ['anon','authenticated','service_role','indirect']) {
      assert.equal((await one(`select has_function_privilege($1,'public.pitwall_pit_loss_learned_v2(text,integer,text)','execute') ok`,[r])).ok,r==='authenticated');
      for (const table of ['pit_loss_v2','pit_visit_read_v1','retired_pit_visit_v1']) {
        assert.equal((await one(`select has_table_privilege($1,$2,'select,insert,update,delete') ok`,[r,`pitwall_learning.${table}`])).ok,false);
      }
    }
  });
  await t.test('required keys, nulls, types, literals, bounds, clock and precision',async () => {
    const invalid = async v => assert.deepEqual(await store(v),{error:'invalid_payload'});
    for (const body of [undefined,null,[],1,'x',{}]) await invalid(body);
    for (const path of [null,'entry','exit']) {
      const mutate = patch => path ? {...first,[path]:{...first[path],...patch}} : {...first,...patch};
      for (const key of Object.keys(path ? first[path] : first)) {
        await invalid(mutate({[key]:undefined}));
        await invalid(mutate({[key]:{}}));
        if (!['trackConfig','stretchSeconds','skipped'].includes(key)) await invalid(mutate({[key]:null}));
      }
      await invalid(mutate({deviceId:device}));
    }
    for (const [k,values] of Object.entries({
      currentDriverId:['',' Pilot','a\u0090b',42],carId:['a'.repeat(121),'\u00a0GT','GT\n'],trackConfig:['','   ',true],
      observedSessionId:['sim-sub2147483648-s0','sim-uid1-s1001','sim-event0-s0','sim-uid1-s01'],
      segmentId:['seg-A123456789ab'],transportSessionId:['simhub-0'],connectorVersion:['0.7.6','0.7.6.123456'],
      visitUid:[first.visitUid.toUpperCase(),first.visitUid.replace('4c7f','3c7f')],revision:['1',2],policyVersion:['1',3],
      sessionState:['green'],sessionType:['race'],isInCar:[false],isStartSequence:[true],skipped:[false],jumped:[true],
      trackId:[0,1.1,2147483648,'42'],playerCarIdx:[128,-1,.1,'0'],laneSeconds:[50.0001,49.999,301,'50'],
      standingSeconds:[50,-1,.0001,'1'],stretchSeconds:[0,.0001,50,'16'],policyUpdatedAt:['2026-02-29T00:00:00.000000Z'],
    })) for (const value of values) await invalid({...first,[k]:value});
    for (const patch of [{onPitRoad:true},{sessionTimeSeconds:641.000502},{sessionTimeSeconds:590},
      {lapDistancePct:1.1},{lapDistancePct:.123456},{lapDistancePct:.905},{capturedAt:first.entry.capturedAt},
      {capturedAt:stamp(now+120000)},{capturedAt:'2026-10-10T24:00:00.000000Z'}]) await invalid({...first,exit:{...first.exit,...patch}});
    await invalid({...first,entry:{...first.entry,lapDistancePct:1},exit:{...first.exit,lapDistancePct:0}});
    assert.equal((await rows()).length,1);
  });
  await t.test('minimum changes after lookup gate both retries and new UIDs',async () => {
    const lookup = () => role('service_role','select minimum v from public.simhub_ingest_devices where token_hash=$1',[token]);
    const blocked = {error:'connector_update_required'};
    const before = await rows();
    await exec('begin');
    try {
      assert.equal(await lookup(),null);
      await exec(`insert into simhub_updates.holds values ('${device}','0.8.0.1')`);
      assert.equal(await lookup(),'0.8.0.1');
      assert.deepEqual(await store(visit(7)),blocked);
      assert.deepEqual(await store(first),blocked);
      assert.deepEqual(await rows(),before);
      const current = {...visit(8),connectorVersion:'0.8.0.10'};
      await exec("update simhub_updates.policy set minimum='0.8.0.9'");
      assert.deepEqual(await store({...visit(7),connectorVersion:'0.8.0.2'}),blocked);
      assert.deepEqual(await store(current),ack(current));
      await exec("update simhub_updates.policy set minimum='0.8.0.10'");
      assert.deepEqual(await store(current),ack(current,'duplicate'));
      await exec('delete from simhub_updates.policy');
      assert.deepEqual(await store(current),{error:'unavailable'});
    } finally { await exec('rollback'); }
  });
  await t.test('grant revocation, stale epoch, delayed entry and read isolation',async () => {
    for (const update of ["public.simhub_devices set revoked_at=now(),device_status='revoked'",
      `public.simhub_devices set race_id='${owner}',team_id='${owner}',expires_at=now()-interval '1 second'`,
      ...['capture_enabled','personal_fit_enabled','serving_enabled'].map(k=>`pitwall_learning.account_policy set ${k}=false`),
      ...['capture_enabled','observation_enabled'].map(k=>`pitwall_learning.runtime_settings set ${k}=false`)]) {
      await exec(`begin; update ${update}`);
      assert.equal(await grant(),null);
      assert.deepEqual(await store(first),{error:update.startsWith('public')?'invalid_device':'policy_denied'});
      assert.equal((await read()).source,'none');
      await exec('rollback');
    }
    const totals = () => role('authenticated',"select public.admin_intelligence_v1()->'pit' v");
    await assert.rejects(totals(),{code:'42501'});
    await exec(`begin; insert into public.profiles(user_id) values ('${owner}');
      insert into public.user_roles(user_id,role) values ('${owner}','super_admin')`);
    assert.deepEqual(await totals(),[{car:'GT',trackId:42,visits:1,paired:1}]);
    await exec("update pitwall_learning.account_policy set updated_at=updated_at+interval '1 microsecond'");
    assert.deepEqual(await totals(),[]);
    assert.notEqual((await grant()).policyUpdatedAt,policyUpdatedAt);
    assert.deepEqual(await store(first),{error:'policy_denied'});
    assert.equal((await read()).source,'none');
    await exec('rollback; begin; update pitwall_learning.account_policy set retention_source_days=1');
    assert.deepEqual(await store(visit(9,now-2*86400000)),{error:'visit_out_of_window'});
    assert.deepEqual(await store(visit(10)),ack(visit(10)));
    await exec("rollback; set request.jwt.claim.sub='22222222-2222-4222-8222-222222222222'");
    assert.equal((await read()).source,'none');
    await exec(session);
    assert.deepEqual(await store({...first,policyVersion:2}),{error:'policy_denied'});
    assert.equal((await read()).source,'insufficient');
  });
  await t.test('lost response, database restart, immutable replay and delayed stop',async () => {
    const loadDataDir = await db.dumpDataDir();
    await db.close();
    db = await PGlite.create({loadDataDir});
    await exec(session);
    assert.deepEqual(await store(Object.fromEntries(Object.entries(first).reverse())),ack(first,'duplicate'));
    assert.deepEqual(await store({...first,trackConfig:'Full'}),{error:'visit_conflict'});
    assert.deepEqual((await rows())[0].visit_body,first);
    assert.deepEqual(await store(visit(2)),ack(visit(2)));
    const older = {...visit(3,now-2*86400000),standingSeconds:15};
    assert.deepEqual(await store(older),ack(older));
    assert.equal((await read()).lastStandingSeconds,10);
    assert.equal((await read()).samples,3);
    await exec('begin; update pitwall_learning.account_policy set retention_source_days=1');
    assert.equal((await read()).samples,2);
    await exec('rollback');
    assert.deepEqual(await one(`select (select count(*) from public.simhub_telemetry_latest) latest,
      (select count(*) from pitwall_learning.pit_visits) legacy`),{latest:0,legacy:0});
  });
  await t.test('policy 2, null stretch, exact limits and transaction locks',async () => {
    await exec('begin; update pitwall_learning.account_policy set policy_version=2');
    const v = {...visit(91),policyVersion:2,stretchSeconds:null,trackConfig:'Épreuve',trackId:2147483647,
      observedSessionId:'sim-sub2147483647-s1000',playerCarIdx:127,entry:{...first.entry,lapDistancePct:1},
      exit:{...first.exit,sessionTimeSeconds:641.000501}};
    assert.deepEqual(await store(v),ack(v));
    assert.deepEqual(await store(v),ack(v,'duplicate'));
    assert.equal((await rows()).at(-1).entry_pct,'0.00000');
    const {held} = await one(`select count(distinct relation) held from pg_locks where pid=pg_backend_pid()
      and mode='RowShareLock' and relation in ('public.simhub_devices'::regclass,
      'pitwall_learning.account_policy'::regclass,'pitwall_learning.runtime_settings'::regclass)`);
    assert.equal(held,3);
    assert.equal((await one(`select count(*) n from pg_locks where locktype='advisory' and classid=143500 and granted`)).n,1);
    await exec('rollback');
  });
  await t.test('no receipt when storage mutates a projected field; statement rolls back',async () => {
    const before = await rows();
    await exec(`create function public.break_visit() returns trigger language plpgsql as $$
      begin new.standing_seconds:=0; return new; end $$;
      create trigger break_visit before insert on pitwall_learning.pit_loss_v2
      for each row execute function public.break_visit()`);
    try { await assert.rejects(store(visit(400)),/Pit visit readback failed/); }
    finally { await exec('drop trigger break_visit on pitwall_learning.pit_loss_v2; drop function public.break_visit()'); }
    assert.deepEqual(await rows(),before);
  });
  const legacy = async id => {
    const frame = {sequence:id,protocolVersion:3,observationPolicyRequested:true,transportSessionId:'legacy',
      identity:{currentDriverId:'Pilot',carId:'GT',trackId:42},session:{sessionType:'Race',isInCar:true,observedSessionId:`sim-sub${id}-s2`},
      pitVisits:[{entryPct:.905,exitPct:.065,laneSeconds:50,standingSeconds:10,stretchSeconds:16,jumped:false,skipped:null}]};
    await one(`insert into public.simhub_telemetry_latest(device_id,owner_user_id,session_id,sequence,captured_at,
      connector_id,game,telemetry,current_driver_id,car_id,v3_normalized,connector_version)
      values ($1,$2,'legacy',$3,now(),'test','IRacing','{}','Pilot','GT',$4,'0.7.6.11') on conflict(device_id)
      do update set sequence=excluded.sequence,received_at=now(),v3_normalized=excluded.v3_normalized`,[device,owner,id,JSON.stringify(frame)]);
  };
  await t.test('safe disable retains equal measurements and .11 deduplication; forward again',async () => {
    const before = await rows();
    await exec(sql(`rollbacks/${name}`));
    await assert.rejects(store(first),{code:'42883'});
    await assert.rejects(grant(),{code:'42883'});
    assert.deepEqual(await rows(),before);
    await legacy(12345); await legacy(12345);
    assert.equal((await rows()).length,4);
    await exec(sql(`migrations/${name}`));
    assert.deepEqual(await store(first),ack(first,'duplicate'));
    assert.deepEqual((await rows()).slice(0,3),before);
    assert.equal((await read()).samples,4);
  });
  await t.test('both paths prune by exit; retired ties cannot be reinserted',async () => {
    for (let i=4;i<=49;i++) assert.deepEqual(await store(visit(i)),ack(visit(i)));
    await legacy(12346);
    assert.equal((await rows()).length,50);
    assert.equal((await rows()).some(r=>r.visit_uid===visit(3).visitUid),false);
    assert.deepEqual(await store(visit(50)),ack(visit(50)));
    const before = await rows();
    assert.deepEqual(await store(first),{error:'visit_out_of_window'});
    assert.deepEqual(await store(visit(51,now-600000)),{error:'visit_out_of_window'});
    assert.deepEqual(await rows(),before);
    assert.equal((await grant()).policyUpdatedAt,policyUpdatedAt);
    assert.deepEqual(await store(visit(52)),ack(visit(52)));
    assert.equal((await rows()).length,50);
    assert.equal((await read()).samples,50);
  });
});
