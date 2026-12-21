// Optional: PATH=<Postgres bin>:$PATH node supabase/tests/pit-visit-concurrency.mjs
// New disposable Unix-socket cluster only. Never use an existing server.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { createRoles, loadProductionClone } from './support/production-clone.mjs';

const dir = mkdtempSync(join(tmpdir(),'visit-'));
const data = join(dir,'data');
const env = { PATH:process.env.PATH, LANG:'C', PGCONNECT_TIMEOUT:'3' };
const args = ['-XqAt','-v','ON_ERROR_STOP=1','-h',dir,'-p','55932','-U','postgres','-d','postgres'];
const run = (binary,a,input) => execFileSync(binary,a,{input,env,encoding:'utf8',timeout:60000});
const sql = input => run('psql',args,`set client_min_messages=warning; set statement_timeout='5s';\n${input}`).trim();
const owner = '11111111-1111-4111-8111-111111111111';
const token = 'a'.repeat(64);
const now = Date.now();
const stamp = offset => new Date(now+offset).toISOString().replace('Z','123Z');
const visit = {visitUid:'18a9a9ee-1b7c-4c7f-8d21-e97800cb72c1',revision:1,
  transportSessionId:'simhub-0123456789abcdef0123456789abcdef',observedSessionId:'sim-sub12345-s2',
  segmentId:'seg-0123456789ab',currentDriverId:'Pilot',carId:'GT',trackId:42,trackConfig:null,playerCarIdx:1,
  connectorVersion:'0.8.0.0',policyVersion:1,policyUpdatedAt:stamp(-100000),sessionType:'Race',sessionState:'racing',
  isInCar:true,isStartSequence:false,entry:{capturedAt:stamp(-60000),sessionTimeSeconds:591,lapDistancePct:.905,onPitRoad:true},
  exit:{capturedAt:stamp(-10000),sessionTimeSeconds:641,lapDistancePct:.065,onPitRoad:false},
  laneSeconds:50,standingSeconds:10,stretchSeconds:16,jumped:false,skipped:null};
const store = `set role service_role; set request.jwt.claim.role='service_role';
  select public.simhub_store_pit_visit_v1('${token}','${JSON.stringify(visit)}');`;
let running = false;
let holder;
try {
  run('initdb',['-D',data,'-U','postgres','--no-locale','-E','UTF8','--auth-local=trust','--auth-host=reject']);
  run('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',`-k ${dir} -p 55932 -c listen_addresses='' -c shared_buffers=16MB -c max_connections=10`,'-w','start']);
  running = true;
  assert.equal(sql('select current_setting(\'data_directory\')'),data);
  const ddl = [];
  const sink = {exec:stmt=>ddl.push(stmt)};
  await createRoles(sink);
  await loadProductionClone(sink,new URL('./fixtures/simhub-production-schema-20261121.sql.gz',import.meta.url));
  sql(ddl.join('\n'));
  sql('create role pitwall_learning_worker');
  for (const migration of [
    '20261121121000_personal_pit_visits','20261121122000_persist_pace_identity_guard',
    '20261125090000_pitwall_learning_pit_visits','20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read','20261125101500_pitwall_circuit_prior',
    '20261125113000_pitwall_learning_race_only','20261216143500_personal_pit_loss_v2',
    '20261219030000_simhub_update_policy','20261219163000_pit_visit_v1',
  ]) sql(readFileSync(new URL(`../migrations/${migration}.sql`,import.meta.url),'utf8'));
  sql(`insert into auth.users(id) values ('${owner}');
    insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','${owner}','${token}','test','Replay','active_unbound');
    insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled) values (1,true,true);
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled,updated_at)
      values ('${owner}',true,true,true,false,'${visit.policyUpdatedAt}');`);
  holder = spawn('psql',args,{env,stdio:['pipe','pipe','inherit']});
  const lines = createInterface({input:holder.stdout});
  const reply = once(lines,'line',{signal:AbortSignal.timeout(10000)});
  holder.stdin.write(`begin; ${store}\n`);
  assert.equal(JSON.parse((await reply)[0]).result,'inserted');
  assert.deepEqual(JSON.parse(sql(store)),{error:'unavailable'});
  for (const table of ['public.simhub_devices','pitwall_learning.account_policy','pitwall_learning.runtime_settings']) {
    sql(`do $$ begin perform from ${table} for update nowait; raise exception 'missing lock'; exception when lock_not_available then null; end $$;`);
  }
  const hold = `insert into simhub_updates.holds select id,'0.8.0.1' from public.simhub_devices`;
  const global = `update simhub_updates.policy set minimum='0.8.0.1'`;
  assert.equal(sql('set role service_role; select minimum is null from public.simhub_ingest_devices'),'t');
  for (const change of [hold,global]) {
    sql(`set lock_timeout='100ms'; do $$ begin ${change}; raise exception 'missing version lock';
      exception when lock_not_available then null; end $$;`);
  }
  const pending = once(lines,'line',{signal:AbortSignal.timeout(10000)});
  holder.stdin.write(`commit; reset role; begin; ${hold}; select 'pending';\n`);
  assert.equal((await pending)[0],'pending');
  assert.deepEqual(JSON.parse(sql(store)),{error:'unavailable'});
  const done = once(holder,'exit');
  holder.stdin.end('rollback;\n');
  assert.equal((await done)[0],0);
  assert.equal(JSON.parse(sql(store)).result,'duplicate');
  assert.deepEqual(JSON.parse(sql(`begin isolation level repeatable read; ${store} rollback;`)),{error:'unavailable'});
  assert.equal(sql('select minimum is null from public.simhub_ingest_devices'),'t');
  sql(hold);
  assert.deepEqual(JSON.parse(sql(store)),{error:'connector_update_required'});
  sql(`delete from simhub_updates.holds; ${global}`);
  assert.deepEqual(JSON.parse(sql(store)),{error:'connector_update_required'});
  console.log('PASS first hold INSERT and global UPDATE excluded through commit, then enforced');
  assert.equal(sql('select count(*) from pitwall_learning.pit_loss_v2'),'1');
  console.log('PASS',sql('show server_version'),'two sessions: held insert, competing retry denied, all three authority locks, commit, duplicate, one row');
} finally {
  if (holder && holder.exitCode===null) holder.kill();
  if (running) run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
  rmSync(dir,{recursive:true,force:true});
}
