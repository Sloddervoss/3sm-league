// node --test supabase/tests/pit-facts-v1.test.mjs — offline PostgreSQL/WASM only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { createRoles, loadProductionClone, splitStatements } from './support/production-clone.mjs';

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
  // Rehearse the combined learning migrations as the disposable schema owner.
  await exec('create role pitwall_learning_worker; alter role supabase_admin superuser');
  for (const m of [
    '20261121121000_personal_pit_visits','20261121122000_persist_pace_identity_guard',
    '20261122134500_pitwall_learning_fleet_eligibility',
    '20261124213000_pitwall_learning_server_fuel_evidence','20261124224500_pitwall_learning_server_fuel_record',
    '20261125090000_pitwall_learning_pit_visits','20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read','20261125094500_pitwall_learning_session_gate',
    '20261125101500_pitwall_circuit_prior','20261125113000_pitwall_learning_race_only',
    '20261215223905_pitwall_learning_recent_personal_source','20261216143500_personal_pit_loss_v2',
    '20261216150000_admin_intelligence_v1','20261219022000_personal_pit_loss_source',
    '20261219030000_simhub_update_policy','20261219163000_pit_visit_v1',
  ]) await exec(file(`migrations/${m}.sql`));
  await exec(`begin; set local role supabase_admin; ${file('migrations/20261219184500_line_v1.sql')}\ncommit;`);
  await exec(file('migrations/20261219184600_fuel_source_guard.sql'));
  await exec(file('migrations/20261219190500_line_shadow.sql'));
  await exec('alter role supabase_admin nosuperuser; grant select on auth.users to supabase_admin');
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
  const sibling='22222222-2222-4222-8222-222222222222';
  const hash='c'.repeat(64);
  await exec(`insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
    values ('${sibling}','${owner}','${hash}','second','Sibling','active_unbound')`);
  await apply();
  await t.test('ACL including indirect defaults; claim and device checks',async()=>{
    for (const role of ['anon','authenticated','indirect','pitwall_learning_worker','service_role']) {
      if(role!=='service_role') await assert.rejects(fact(stop,role),{code:'42501'});
      assert.equal((await one(`select has_table_privilege($1,'pitwall_learning.pit_fact_cutoff_v1','select,insert,update,delete,truncate') allowed`,[role])).allowed,false);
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
  await t.test('device withdrawal never rotates sibling grants or invalidates other learning',async()=>{
    await exec('begin');
    try {
      assert.equal((await call('simhub_store_pit_visit_v1',v,'service_role',hash)).result,'inserted');
      assert.deepEqual(await fact(stop,'service_role',hash),ack(stop));
      await exec(`update public.simhub_devices set token_hash=repeat('d',64) where id='${owner}'`);
      assert.equal((await call('simhub_pit_visit_grant_v1',null,'service_role',hash)).policyUpdatedAt,v.policyUpdatedAt);
      assert.deepEqual(await one('select count(*)::int n from pitwall_learning.pit_visit_read_v1'),{n:2});
      assert.deepEqual(await fact(stop,'service_role',hash),ack(stop,'duplicate'));
      assert.deepEqual(await fact(stop,'service_role','d'.repeat(64)),denied);
    } finally { await exec('rollback'); }
  });
  await t.test('sibling revocation preserves real fuel and line selection',async()=>{
    await exec('begin');
    try {
      // Reuse only the two synthetic seed functions, not their standalone psql harnesses.
      for (const [fixture,signature] of [['line-shadow','public.fixture_line('],['fuel-source-guard','pg_temp.seed(']]) {
        const sql=splitStatements(file(`tests/pitwall-learning-${fixture}.sql`)).find(s=>s.includes(`FUNCTION ${signature}`));
        assert.ok(sql);
        await exec(sql);
      }
      // Older seed helpers omit pooling; use explicit opt-out by default for this transaction only.
      await exec(`alter table pitwall_learning.account_policy alter column pooling_enabled set default false;
        grant usage on schema pitwall_learning to pitwall_learning_worker;
        update pitwall_learning.runtime_settings set worker_enabled=true,shadow_enabled=true,
          fuel_collection_started_at=now()-interval '1 day';
        select public.fixture_line(1,1,1,date_trunc('second',now())-interval '1 second');
        select pg_temp.seed(2,'0.7.6.11',true,'clean');
        set local role pitwall_learning_worker;
        do $$ declare j jsonb; begin
          for j in select value from jsonb_array_elements(pitwall_learning.claim_jobs(20,60)) loop
            assert pitwall_learning.materialize_capture_batch((j->>'job_id')::uuid,(j->>'lease_token')::uuid)->>'ok'='true';
          end loop;
        end $$;`);
      await exec('reset role');
      const selected=()=>one(`select (select count(*)::int from pitwall_learning.line_current) lines,
        (select count(*)::int from pitwall_learning.source_revisions r where pitwall_learning.fuel_bound_route(r)='v2') fuel`);
      assert.deepEqual(await selected(),{lines:1,fuel:1});
      await exec(`insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
        select gen_random_uuid(),owner_user_id,repeat(md5(owner_user_id::text),2),'other-'||owner_user_id,'Other','active_unbound'
        from pitwall_learning.account_policy where owner_user_id<>'${owner}';
        update public.simhub_devices set revoked_at=now(),device_status='revoked' where device_name='Other'`);
      assert.deepEqual(await selected(),{lines:1,fuel:1});
    } finally { await exec('rollback'); }
  });
  await t.test('a pending fact cannot return via a late F2 parent after runtime reset',async()=>{
    const visitUid='18a9a9ee-1b7c-4c7f-8d21-e97800cb72c4';
    const late={...stop,visitUid};
    await exec('begin');
    try {
      assert.deepEqual(await fact(late),{error:'parent_pending'});
      await exec(`delete from pitwall_learning.runtime_settings;
        insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled) values (1,true,true)`);
      assert.equal((await store({...v,visitUid})).result,'inserted');
      assert.deepEqual(await fact(late),denied);
      assert.deepEqual(await fact(stop),denied);
    } finally { await exec('rollback'); }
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
      assert.equal(fresh,v.policyUpdatedAt);
      assert.deepEqual(await projection(),projected);
      assert.deepEqual(await store(v),parentAck);
      assert.deepEqual(await fact(stop),denied);
      assert.deepEqual(await fact(gate),denied);
      const start=Date.now();
      const next={...v,policyUpdatedAt:fresh,visitUid:'18a9a9ee-1b7c-4c7f-8d21-e97800cb72c3',
        entry:{...v.entry,capturedAt:stamp(start+2000)},exit:{...v.exit,capturedAt:stamp(start+52000)}};
      assert.equal((await store(next)).result,'inserted');
      const freshStop={...stop,visitUid:next.visitUid,policyUpdatedAt:fresh,entryAt:next.entry.capturedAt,exitAt:next.exit.capturedAt};
      assert.deepEqual(await fact(freshStop),ack(freshStop));
      const staleGate={...freshStop,kind:'gate',facts:{...gate.facts,
        b:{lo:tick(start-now+52900,641.9,.069),hi:tick(start-now+53100,642.1,.071)}}};
      assert.deepEqual(await fact(staleGate),denied);
      const freshGate={...staleGate,facts:{...staleGate.facts,
        a:{lo:tick(start-now+900,589.9,.899),hi:tick(start-now+1100,590.1,.901)}}};
      assert.deepEqual(await fact(freshGate),ack(freshGate));
      // F2 accepts modest positive clock skew. Even that already-received parent must stay retired for facts.
      await exec(`update ${table} set ${off}; update ${table} set ${on}`);
      assert.deepEqual(await fact(freshStop),denied);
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
    assert.deepEqual(await projection(),projected);
    await exec('rollback');
    await apply();
    assert.deepEqual(await fact(stop),ack(stop,'duplicate'));
    assert.equal((await call('simhub_store_pit_visit_v1',v,'service_role',hash)).result,'inserted');
    assert.deepEqual(await fact(stop,'service_role',hash),ack(stop));
    await disable();
    await exec(`update public.simhub_devices set revoked_at=now(),device_status='revoked' where id='${sibling}';
      update public.simhub_devices set revoked_at=null,device_status='active_unbound' where id='${sibling}'`);
    assert.equal((await grant()).policyUpdatedAt,v.policyUpdatedAt);
    assert.deepEqual(await store(v),parentAck);
    await apply();
    assert.deepEqual(await fact(stop,'service_role',hash),denied);
    assert.deepEqual(await fact(stop),ack(stop,'duplicate'));
    await disable();
    await exec(`update pitwall_learning.pit_loss_v2 set visit_body=jsonb_set(visit_body,'{entry,capturedAt}',to_jsonb('${stamp(now-181*86400000)}'::text));
      select pitwall_learning.fuel_worker_retention(1)`);
    const remaining=(await rows()).find(row=>row.device_id===owner);
    assert.equal(remaining.stop_v1,null); assert.equal(remaining.gate_v1,null);
  });
});
