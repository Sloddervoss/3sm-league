// node --test supabase/tests/pit-facts-v1.test.mjs — offline PostgreSQL/WASM only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { createRoles, loadProductionClone } from './support/production-clone.mjs';

const file = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
const migration = '20261219213000_pit_facts_v1';
const owner = '11111111-1111-4111-8111-111111111111';
const token = 'a'.repeat(64);
const stamp = ms => new Date(ms).toISOString().replace('Z','456Z');
const invalid = {error:'invalid_payload'};
const denied = {error:'policy_denied'};
const ack = (f,result='inserted') => ({stored:true,visitUid:f.visitUid,revision:1,kind:f.kind,result});

test('private supplemental receipts', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const exec = q => db.exec(q);
  const one = async (q,args=[]) => (await db.query(q,args)).rows[0];
  const call = async (fn,body,role='service_role',hash=token) => {
    await exec(`set role ${role}`);
    try { return (await one(`select public.${fn}($1${body?', $2':''}) v`,body?[hash,JSON.stringify(body)]:[hash])).v; }
    finally { await exec('reset role'); }
  };
  const fact = (...args) => call('simhub_store_pit_fact_v1',...args);
  const store = v => call('simhub_store_pit_visit_v1',v);
  const grant = () => call('simhub_pit_visit_grant_v1');
  const rows = async () => (await db.query('select * from pitwall_learning.pit_loss_v2 order by id')).rows;
  const apply = () => exec(file(`migrations/${migration}.sql`));
  const disable = () => exec(file(`rollbacks/${migration}.sql`));
  await createRoles(db);
  await loadProductionClone(db,new URL('./fixtures/simhub-production-schema-20261121.sql.gz',import.meta.url));
  await exec('create role pitwall_learning_worker');
  for (const m of [
    '20261121121000_personal_pit_visits','20261121122000_persist_pace_identity_guard',
    '20261125090000_pitwall_learning_pit_visits','20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read','20261125101500_pitwall_circuit_prior',
    '20261125113000_pitwall_learning_race_only','20261216143500_personal_pit_loss_v2',
    '20261216150000_admin_intelligence_v1','20261219022000_personal_pit_loss_source',
    '20261219030000_simhub_update_policy','20261219163000_pit_visit_v1',
  ]) await exec(file(`migrations/${m}.sql`));
  const now = Date.now();
  const v = JSON.parse(file('functions/simhub-pit-visits-v1/visit.fixture.json'));
  v.connectorVersion='0.8.0.0'; v.policyUpdatedAt=stamp(now-200*86400000);
  v.entry.capturedAt=stamp(now-55000); v.exit.capturedAt=stamp(now-5000);
  await exec(`set request.jwt.claim.role='service_role'; set request.jwt.claim.sub='${owner}';
    insert into auth.users(id) values ('${owner}');
    insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      values ('${owner}','${owner}','${token}','test','Replay','active_unbound');
    insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled) values (1,true,true);
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled,updated_at)
      values ('${owner}',true,true,true,false,'${v.policyUpdatedAt}');
    create role indirect; grant indirect to authenticated;
    alter default privileges grant execute on functions to anon,authenticated,service_role,indirect;
    alter default privileges grant all on tables to anon,authenticated,service_role,indirect;`);
  const context = Object.fromEntries(['visitUid','revision','connectorVersion','policyUpdatedAt','policyVersion',
    'transportSessionId','observedSessionId','segmentId'].map(k=>[k,v[k]]));
  const stop = {...context,entryAt:v.entry.capturedAt,exitAt:v.exit.capturedAt,kind:'stop',facts:{
    waitingSeconds:2,stallStandingSeconds:7,unknownStandingSeconds:1,fuelBeforeLitres:0,fuelAfterLitres:null}};
  const tick = (ms,sessionTimeSeconds,lapDistancePct) => ({capturedAt:stamp(now+ms),sessionTimeSeconds,lapDistancePct});
  const gate = {...stop,kind:'gate',facts:{gateVersion:'trace-grid-1',quality:'provisional',direction:'forward',
    aPct:.9,bPct:.07,a:{lo:tick(-56100,589.9,.899),hi:tick(-55900,590.1,.901)},
    b:{lo:tick(-4100,641.9,.069),hi:tick(-3900,642.1,.071)},pitSegmentSeconds:52,normalSegmentSeconds:null,referenceCount:2}};
  const parentAck = {stored:true,revision:1,visitUid:v.visitUid,result:'duplicate'};
  assert.deepEqual(await store(v),{...parentAck,result:'inserted'});
  const [before] = await rows();
  const projection = () => one('select to_jsonb(v) as body from pitwall_learning.pit_visit_read_v1 v');
  const projected = await projection();
  await apply();
  await t.test('ACL including indirect defaults; claim and device checks',async()=>{
    for (const role of ['anon','authenticated','indirect','pitwall_learning_worker','service_role']) {
      if(role!=='service_role') await assert.rejects(fact(stop,role),{code:'42501'});
      assert.deepEqual(await one(`select has_column_privilege($1,'pitwall_learning.pit_loss_v2','stop_v1','select,update') s,
        has_column_privilege($1,'pitwall_learning.pit_loss_v2','gate_v1','select,update') g`,[role]),{s:false,g:false});
    }
    await exec("set request.jwt.claim.role='authenticated'");
    await assert.rejects(fact(stop),{code:'42501'});
    await exec("set request.jwt.claim.role='service_role'");
    assert.deepEqual(await fact(stop,'service_role','b'.repeat(64)),{error:'invalid_device'});
  });
  await t.test('closed shape, types and interpolation, no writes on rejection',async()=>{
    async function mutations(root,obj,path=[]) {
      for(const key of Object.keys(obj)) {
        const value=obj[key];
        if(value && typeof value==='object') await mutations(root,value,[...path,key]);
        for(const replacement of [undefined,null,true]) {
          if(replacement===null && (value===null || key.startsWith('fuel'))) continue;
          const copy=structuredClone(root);
          path.reduce((x,k)=>x[k],copy)[key]=replacement;
          assert.deepEqual(await fact(copy),invalid,[...path,key,String(replacement)].join('.'));
        }
      }
    }
    for(const f of [stop,gate]) await mutations(f,f);
    for(const patch of [{waitingSeconds:2.003},{fuelAfterLitres:250.001},{fuelBeforeLitres:'3'},{extra:1},{waitingSeconds:2.0001}])
      assert.deepEqual(await fact({...stop,facts:{...stop.facts,...patch}}),invalid);
    for(const patch of [{quality:'verified'},{aPct:.9001},{bPct:.9},{referenceCount:3},{normalSegmentSeconds:10},
      {pitSegmentSeconds:52.004},{a:{...gate.facts.a,hi:tick(-55900,590.151,.901)}},
      {a:{lo:tick(-54900,591.1,.899),hi:tick(-54700,591.3,.901)},pitSegmentSeconds:50.8},
      {b:{...gate.facts.b,hi:tick(-3900,642.1,.068)}}])
      assert.deepEqual(await fact({...gate,facts:{...gate.facts,...patch}}),invalid);
    assert.deepEqual(await rows(),[{...before,stop_v1:null,gate_v1:null}]);
  });
  await t.test('wrap, paired reference, sim crossing, expiry and failed readback',async()=>{
    const wrapped={...gate,facts:{...gate.facts,aPct:0,referenceCount:3,normalSegmentSeconds:14,
      a:{lo:tick(-56100,589.9,.999),hi:tick(-55900,590.1,.001)}}};
    await exec('begin');
    assert.deepEqual(await fact(wrapped),ack(wrapped));
    await exec('rollback');
    const late={...gate.facts,a:{lo:tick(-56100,590.9,.899),hi:tick(-55900,591.1,.901)},pitSegmentSeconds:51};
    assert.deepEqual(await fact({...gate,facts:late}),invalid);
    assert.deepEqual(await fact({...stop,entryAt:stamp(now-181*86400000)}),{error:'visit_out_of_window'});
    await exec(`create function public.break_readback() returns trigger language plpgsql as $$
      begin new.received_at:=new.received_at+interval '1 second'; return new; end $$;
      create trigger break_readback before update on pitwall_learning.pit_loss_v2 for each row execute function public.break_readback()`);
    await assert.rejects(fact(stop),/Pit fact readback failed/);
    await exec('drop trigger break_readback on pitwall_learning.pit_loss_v2; drop function public.break_readback()');
    assert.deepEqual(await rows(),[{...before,stop_v1:null,gate_v1:null}]);
  });
  await t.test('parent pending vs retired, context and slot conflict, F2 unchanged',async()=>{
    const pending={...stop,visitUid:'18a9a9ee-1b7c-4c7f-8d21-e97800cb72c2'};
    assert.deepEqual(await fact(pending),{error:'parent_pending'});
    await exec(`insert into pitwall_learning.retired_pit_visit_v1 values ('${owner}','${owner}','${pending.visitUid}',now())`);
    assert.deepEqual(await fact(pending),{error:'visit_out_of_window'});
    for(const patch of [{segmentId:'seg-aaaaaaaaaaaa'},{connectorVersion:'0.8.0.1'},{entryAt:stamp(now-55001)}])
      assert.deepEqual(await fact({...stop,...patch}),{error:'fact_conflict'});
    for(const f of [gate,stop]) {
      assert.deepEqual(await fact(f),ack(f));
      assert.deepEqual(await fact(f),ack(f,'duplicate'));
    }
    assert.deepEqual(await fact({...stop,facts:{...stop.facts,fuelAfterLitres:1}}),{error:'fact_conflict'});
    assert.deepEqual(await fact({...gate,facts:{...gate.facts,referenceCount:3,normalSegmentSeconds:15}}),{error:'fact_conflict'});
    assert.deepEqual(await store(v),parentAck);
    assert.deepEqual(await rows(),[{...before,stop_v1:stop,gate_v1:gate}]);
    assert.deepEqual(await projection(),projected);
    await exec(`begin; insert into simhub_updates.holds values ('${owner}','0.8.0.1')`);
    assert.deepEqual(await fact(stop),{error:'connector_update_required'});
    await exec('rollback');
    await exec("begin; update simhub_updates.policy set minimum='0.8.0.1'");
    assert.deepEqual(await fact(stop),{error:'connector_update_required'});
    await exec('rollback');
  });
  await t.test('withdraw and re-enrol without client epoch update, stale replay refused',async()=>{
    for(const [table,off,on] of [
      ['pitwall_learning.account_policy','serving_enabled=false',`serving_enabled=true,updated_at='${v.policyUpdatedAt}'`],
      ['pitwall_learning.runtime_settings','observation_enabled=false','observation_enabled=true'],
      ['public.simhub_devices',"revoked_at=now(),device_status='revoked'","revoked_at=null,device_status='active_unbound'"],
    ]) {
      await exec(`begin; update ${table} set ${off}`);
      assert.equal(await grant(),null);
      assert.deepEqual(await rows(),[{...before,stop_v1:null,gate_v1:null}]);
      await exec(`update ${table} set ${on}`);
      const fresh=(await grant()).policyUpdatedAt;
      assert.notEqual(fresh,v.policyUpdatedAt);
      assert.deepEqual(await fact(stop),denied);
      const next={...v,policyUpdatedAt:fresh,visitUid:'18a9a9ee-1b7c-4c7f-8d21-e97800cb72c3',
        entry:{...v.entry,capturedAt:stamp(Date.now()+1000)},exit:{...v.exit,capturedAt:stamp(Date.now()+51000)}};
      assert.equal((await store(next)).result,'inserted');
      const freshStop={...stop,visitUid:next.visitUid,policyUpdatedAt:fresh,entryAt:next.entry.capturedAt,exitAt:next.exit.capturedAt};
      assert.deepEqual(await fact(freshStop),ack(freshStop));
      await exec('rollback');
    }
  });
  await t.test('safe disable retains history, F2, withdrawal and periodic expiry; reapply',async()=>{
    await disable(); await disable();
    await assert.rejects(fact(stop),{code:'42501'});
    assert.deepEqual(await store(v),parentAck);
    assert.deepEqual(await rows(),[{...before,stop_v1:stop,gate_v1:gate}]);
    await exec('begin; update pitwall_learning.account_policy set capture_enabled=false');
    assert.deepEqual(await rows(),[{...before,stop_v1:null,gate_v1:null}]);
    await exec('rollback');
    await apply();
    assert.deepEqual(await fact(stop),ack(stop,'duplicate'));
    await disable();
    await exec(`update pitwall_learning.pit_loss_v2 set visit_body=jsonb_set(visit_body,'{entry,capturedAt}',to_jsonb('${stamp(now-181*86400000)}'::text));
      select pitwall_learning.fuel_worker_retention(1)`);
    const [remaining]=await rows();
    assert.equal(remaining.stop_v1,null); assert.equal(remaining.gate_v1,null);
  });
});
