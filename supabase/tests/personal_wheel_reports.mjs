// PGBIN=/absolute/path/to/bin node supabase/tests/personal_wheel_reports.mjs
// Synthetic only. Never connect to a supplied DB. Git fallback supports sparse trees.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

const dir = mkdtempSync(join(tmpdir(),'wh-'));
const env = {PATH:process.env.PATH, PGHOST:dir, PGUSER:'postgres', PGDATABASE:'wheel_fixture', LC_ALL:'C'};
const bin = tool => join(process.env.PGBIN,tool);
const run = (tool,...args) => execFileSync(bin(tool),args,{env,encoding:'utf8'});
const args = ['-XqAt','-v','ON_ERROR_STOP=1'];
const guard = `do $$ begin if current_database()<>'wheel_fixture' or current_setting('listen_addresses')<>''
  or inet_server_addr() is not null then raise exception 'isolated DB required'; end if; end $$;`;
const sql = q => execFileSync(bin('psql'),args,{env,input:guard+'\n'+q,encoding:'utf8'}).trim();
const file = path => existsSync(path) ? readFileSync(path) : execFileSync('git',['show','HEAD:'+path],{maxBuffer:8000000});
const migration = '20261221150131_personal_wheel_reports.sql';
const apply = () => sql(readFileSync('supabase/migrations/'+migration,'utf8'));
const owner = '11111111-1111-4111-8111-111111111111';
const device = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const role = (id=owner) => `set role authenticated; set request.jwt.claim.role='authenticated'; set request.jwt.claim.sub='${id}';`;
const read = (id=owner) => JSON.parse(sql(role(id)+`select public.get_personal_wheel_stops('${device}')`)).stops;
const wheels = ['new','used','retained','unknown'];
const withdraw = Array(4).fill('unknown');
const post = (s,rev,w) => `select public.report_personal_wheel_stop('${device}','${s.sessionKey}',${s.anchorSeq},${rev},'${JSON.stringify(w)}');`;
const save = (s,rev,w,id) => JSON.parse(sql(role(id)+post(s,rev,w)));
const ok = revision => ({ok:true,revision});
const no = {ok:false};
const count = () => Number(sql('select count(*) from wheel_private.reports'));
async function setup() {
  const loader = file('supabase/tests/support/production-clone.mjs');
  const {createRoles,loadProductionClone} = await import('data:text/javascript;base64,'+loader.toString('base64'));
  const archive = join(dir,'schema.gz');
  writeFileSync(archive,file('supabase/tests/fixtures/simhub-production-schema-20261121.sql.gz'));
  const parts = [], db = {exec:q=>parts.push(q)};
  await createRoles(db);
  await loadProductionClone(db,archive);
  sql(parts.join('\n'));
  sql('create role pitwall_learning_worker; alter role supabase_admin superuser');
  const paths = execFileSync('git',['ls-files','supabase/migrations'],{encoding:'utf8'}).split('\n');
  for (const prefix of ['20261121121000','20261121122000','20261122134500','20261124213000','20261124224500','20261125090000','20261125093000_pitwall_pit_loss_learned','20261125093000_pitwall_pit_loss_read','20261125094500','20261125101500','20261125113000','20261125190000','20261215223905','20261216143500','20261216150000','20261219022000','20261219030000','20261219163000','20261219184500','20261219184600','20261219190500','20261219213000','20261221121857']) {
    const path = paths.find(x=>x.startsWith('supabase/migrations/'+prefix));
    console.log(path);
    sql(`set role supabase_admin; ${file(path)}`);
  }
  // The schema-only fixture excludes ACLs. Restore legacy application entrypoints.
  sql(`grant usage on schema pitwall_learning to pitwall_learning_worker;
    grant execute on function pitwall_learning.fuel_worker_retention(integer) to pitwall_learning_worker;
    create role inherited_api; grant inherited_api to anon;
    alter default privileges in schema public grant execute on functions to anon,authenticated,service_role,inherited_api;
    insert into auth.users(id) values ('${owner}'),('${other}');
    insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      values ('${device}','${owner}',repeat('a',64),'test','Replay','active_unbound');
    insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled,shadow_enabled,worker_enabled) values (1,true,true,true,true);
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled)
      values ('${owner}',true,true,true,false);`);
}
function ingest(session,flags,kind) {
  const start = Date.now()-500;
  const frames = flags.map((onPitRoad,frameSequence)=>({sessionKey:session,frameSequence,onPitRoad,lap:12,driverName:'Synthetic',
    sessionTimeSeconds:100+frameSequence, observedAt:new Date(start+frameSequence*100),
    raw:{[kind?'shadowSessionV2':'shadowRaceV1']:{...(kind?{kind,policyVersion:1}:{}),owner,race:'race',inCar:true,car:'car',track:2,driver:'A',layout:'GP',compound:1,
      capturedAt:new Date(start+frameSequence*100)}}}));
  assert.equal(sql(`set role service_role; set request.jwt.claim.role='service_role';
    select public.simhub_record_tyre_observations(repeat('a',64),'${JSON.stringify(frames)}')`),String(flags.length));
}
async function check() {
  const retention = `select pg_get_functiondef('pitwall_learning.fuel_worker_retention(integer)'::regprocedure)`;
  const before = sql(retention);
  apply();
  for (const actor of ['anon','service_role','authenticated','pitwall_learning_worker']) {
    assert.equal(sql(`select has_schema_privilege('${actor}','wheel_private','usage') or
      has_table_privilege('${actor}','wheel_private.reports','select,update,insert,delete') or
      has_table_privilege('${actor}','wheel_private.generations','select,update,insert,delete') or
      has_function_privilege('${actor}','wheel_private.rotate()','execute')`),'f');
    for (const sig of ['get_personal_wheel_stops(uuid)','report_personal_wheel_stop(uuid,text,bigint,integer,jsonb)'])
      assert.equal(sql(`select has_function_privilege('${actor}','public.${sig}','execute')`),actor==='authenticated'?'t':'f');
    if(actor!=='authenticated') sql(`set role ${actor}; do $$ begin
      perform public.get_personal_wheel_stops('${device}'); raise exception 'unexpected access';
      exception when insufficient_privilege then null; end $$;`);
  }
  console.log('PASS explicit and inherited ACLs');
  const flags = [false,true,true,true,false];
  sql('select pg_sleep(0.55)');
  ingest('badClock',flags); ingest('badKind',flags,'qualify');
  sql(`update simhub_tyre_observations set raw=jsonb_set(raw,'{shadowRaceV1,capturedAt}','"bad"') where session_key='badClock' and frame_sequence=2`);
  ingest('stale',flags); ingest('future',flags); ingest('rebound',flags); ingest('missing',flags);
  sql(`update simhub_tyre_observations set received_at=now()-interval '25 hours' where session_key='stale';
    update simhub_tyre_observations set received_at=now()+interval '1 hour' where session_key='future';
    update simhub_tyre_observations set driver_name='B' where session_key='rebound' and frame_sequence=2;
    delete from simhub_tyre_observations where session_key='missing' and frame_sequence=2;`);
  ingest('closed',flags);
  ingest('open',[false,true,true]); ingest('partial',[true,true,false]); ingest('gap',[false,true,null,true,false]);
  sql(`insert into public.simhub_tyre_stop_anchors(device_id,session_key,visit_first_seq,anchor_seq,answer,answered_by)
    values ('${device}','closed',1,1,'none','${other}')`);
  const legacy = 'select to_jsonb(a) from public.simhub_tyre_stop_anchors a';
  const old = sql(legacy);
  const shadow = 'select to_jsonb(e) from pitwall_learning.tyre_shadow_exit e order by exit_id';
  const baseline = sql(shadow);
  assert.ok(baseline);
  let [s,...rest] = read();
  assert.deepEqual(rest,[]);
  assert.deepEqual(s,{sessionKey:s.sessionKey,anchorSeq:1,lap:12,exitAt:s.exitAt,revision:0,wheels:null});
  assert.match(s.exitAt,/Z$/);
  assert.deepEqual(read(other),[]); assert.deepEqual(read(''),[]);
  assert.deepEqual(save(s,0,wheels,other),no);
  assert.deepEqual(JSON.parse(sql(role()+post(s,0,null).replace("'null'",'NULL'))),no);
  assert.deepEqual(save({...s,anchorSeq:null},0,wheels),no);
  for (const w of [null,{},[],[...wheels,1],...['bad',null,2,{},['new']].map(x=>[x,...wheels.slice(1)])])
    assert.deepEqual(save(s,0,w),no);
  for (const rev of [-1,1,null]) assert.deepEqual(save(s,rev,wheels),no);
  assert.deepEqual(save({...s,anchorSeq:2},0,wheels),no);
  assert.deepEqual(save({...s,sessionKey:'wrong'},0,wheels),no);
  assert.equal(count(),0);
  assert.deepEqual(save(s,0,wheels),ok(1)); assert.deepEqual(save(s,0,wheels),ok(1));
  assert.equal(count(),1); assert.deepEqual(read(),[{...s,revision:1,wheels}]);
  assert.deepEqual(save(s,0,withdraw),no);
  assert.deepEqual(save(s,1,withdraw),ok(2)); assert.deepEqual(save(s,1,withdraw),ok(2));
  assert.deepEqual(read(),[{...s,revision:2}]); assert.deepEqual(save(s,1,wheels),no);
  console.log('PASS owner, closed visit, invalid payloads, retry, withdrawal');
  assert.equal(sql(shadow),baseline);
  // Exercise repeated invalidation on a separate visit.
  ingest('cycle',flags);
  let cycle = read()[0];
  const stale = [];
  const frame = `where session_key='cycle' and frame_sequence=2`;
  const update = `update simhub_tyre_observations set lap=`;
  const worker = 'set session authorization pitwall_learning_worker; select pitwall_learning.fuel_worker_retention(100)';
  for (const [label,change] of [
    ['no-op',()=>sql(`${update}lap ${frame}`)],
    ['change/restore',()=>{
      sql(`${update}13 where session_key='cycle'`);
      assert.deepEqual(save(cycle,0,wheels),no);
      const changed = read()[0];
      assert.deepEqual(save(changed,0,wheels),ok(1));
      assert.deepEqual(save(changed,1,withdraw),ok(2));
      stale.push(changed);
      sql(`${update}12 where session_key='cycle'`);
    }],
    ...[0,1,2,4].map(seq=>[`delete/restore ${seq}`,()=>sql(`
      create temp table replay as select * from simhub_tyre_observations where session_key='cycle' and frame_sequence=${seq};
      delete from simhub_tyre_observations where session_key='cycle' and frame_sequence=${seq};
      insert into simhub_tyre_observations overriding system value select * from replay;`)]),
    ['inactive/active',()=>{
      sql(`update simhub_devices set device_status='inactive'`);
      assert.deepEqual(read(),[]); assert.deepEqual(save(cycle,0,wheels),no);
      assert.equal(count(),0); sql(worker);
      sql(`update simhub_devices set device_status='active_unbound'`);
    }],
  ]) {
    assert.deepEqual(save(cycle,0,wheels),ok(1));
    assert.deepEqual(save(cycle,1,withdraw),ok(2));
    const [source,expiry] = sql(`select source_key,expires_at from wheel_private.reports where stop_key='${cycle.sessionKey}' and wheels is null`).split('|');
    assert.ok(expiry);
    stale.push(cycle); change();
    assert.equal(sql(`select expires_at from wheel_private.generations where source_key='${source}'`),expiry);
    assert.deepEqual(save(cycle,0,wheels),no,label);
    const fresh = read()[0];
    assert.notEqual(fresh.sessionKey,cycle.sessionKey,label);
    assert.deepEqual(fresh,{...cycle,sessionKey:fresh.sessionKey});
    assert.equal(sql('select count(*) from wheel_private.reports where wheels is not null'),'0');
    cycle = fresh;
  }
  for (const previous of stale) for (const rev of [0,1,2]) assert.deepEqual(save(previous,rev,wheels),no);
  assert.deepEqual(save(cycle,0,wheels),ok(1));
  sql(`delete from simhub_tyre_observations where session_key='cycle'`);
  // Inactivity invalidated both reports. Race on the original visit's fresh generation.
  assert.deepEqual(save(s,0,wheels),no);
  const [reset] = read();
  assert.notEqual(reset.sessionKey,s.sessionKey);
  s = reset;
  const beforeRace = sql(shadow);
  assert.deepEqual(save(s,0,wheels),ok(1)); assert.deepEqual(save(s,1,withdraw),ok(2));
  console.log('PASS no-op, change/restore, delete/reinsert incl anchor and bounds, inactive with retention');
  const a = spawn(bin('psql'),args,{env});
  a.stdin.write(guard+'\nbegin;'+role()+post(s,2,wheels)+'\n');
  assert.deepEqual(JSON.parse((await once(a.stdout,'data'))[0]),ok(3));
  const b = spawn(bin('psql'),args,{env:{...env,PGAPPNAME:'contender'}});
  b.stderr.on('data',x=>console.error(String(x)));
  b.stdin.end(guard+"\nset application_name='contender';"+role()+post(s,2,withdraw));
  await once(b.stdin,'finish');
  let blocked=false;
  for(let n=0;n<50&&!blocked;n++) blocked=sql(`select count(*) from pg_stat_activity where application_name='contender' and wait_event_type='Lock'`)==='1';
  const result = once(b.stdout,'data');
  a.stdin.end('commit;\n');
  assert.deepEqual(JSON.parse((await result)[0]),no); assert.ok(blocked);
  assert.deepEqual(read(),[{...s,revision:3,wheels}]);
  console.log('PASS two overlapping revision writers');
  assert.equal(sql(legacy),old);
  assert.equal(sql(shadow),beforeRace);
  assert.deepEqual(read(other),[]); assert.deepEqual(save(s,3,withdraw,other),no);
  assert.deepEqual(save(s,3,['retained','used','new','unknown']),ok(4));
  sql(`update simhub_tyre_observations set lap=13 where session_key='closed' and frame_sequence=2`);
  assert.equal(count(),0); assert.deepEqual(save(s,0,wheels),no);
  ingest('next',flags); assert.deepEqual(save(read()[0],0,wheels),ok(1));
  sql(`delete from simhub_tyre_observations where session_key='next' and frame_sequence=2`);
  assert.equal(count(),0);
  sql('update pitwall_learning.account_policy set personal_fit_enabled=false');
  assert.deepEqual(read(),[]);
  sql('update pitwall_learning.account_policy set personal_fit_enabled=true');
  assert.deepEqual(read(),[]);
  // Simulate expiry only after cutoff has permanently excluded these visits.
  const generations = () => Number(sql(`select count(*) from wheel_private.generations where source_key<>''`));
  const pending = generations();
  assert.ok(pending>1);
  sql(`update wheel_private.generations set expires_at=now()-interval '1 hour' where source_key<>'';
    set session authorization pitwall_learning_worker; select pitwall_learning.fuel_worker_retention(1)`);
  assert.equal(generations(),pending-1);
  sql(worker); assert.equal(generations(),0);
  sql('select pg_sleep(0.55)');
  ingest('fresh',flags,'practice'); assert.deepEqual(save(read()[0],0,wheels),ok(1));
  sql('update pitwall_learning.account_policy set capture_enabled=false'); assert.equal(count(),0);
  sql('update pitwall_learning.account_policy set capture_enabled=true');
  sql('select pg_sleep(0.55)');
  for(let n=0;n<6;n++) ingest('more'+n,flags);
  assert.equal(read().length,5);
  const recent = read();
  assert.deepEqual(save(recent[0],0,wheels),ok(1));
  assert.deepEqual(save(recent[1],0,withdraw),ok(1));
  assert.deepEqual(save(recent[1],0,wheels),no);
  assert.equal(sql('select count(*) from wheel_private.reports where wheels is null'),'1');
  sql(`update wheel_private.reports set expires_at=now()-interval '1 hour';
    set session authorization pitwall_learning_worker; select pitwall_learning.fuel_worker_retention(1)`);
  assert.equal(count(),1);
  sql('set session authorization pitwall_learning_worker; select pitwall_learning.fuel_worker_retention(1)');
  assert.equal(count(),0);
  assert.deepEqual(save(recent[0],0,wheels),ok(1));
  console.log('PASS source change/delete, withdrawal epoch, cap and worker prune');
  sql(readFileSync('supabase/rollbacks/'+migration,'utf8'));
  assert.equal(sql(retention),before); assert.equal(sql(legacy),old);
  assert.equal(sql(`select to_regnamespace('wheel_private') is null and to_regprocedure('public.get_personal_wheel_stops(uuid)') is null`),'t');
  apply(); assert.deepEqual(save(recent[0],0,wheels),no);
  assert.deepEqual(save(read()[0],0,wheels),ok(1));
  sql('update pitwall_learning.runtime_settings set observation_enabled=false');
  assert.equal(count(),0); assert.deepEqual(read(),[]);
  sql('update pitwall_learning.runtime_settings set observation_enabled=true; select pg_sleep(0.55)');
  assert.deepEqual(read(),[]); ingest('last',flags); assert.deepEqual(save(read()[0],0,wheels),ok(1));
  sql(`update simhub_devices set device_status='revoked',revoked_at=now()`);
  assert.equal(count(),0); assert.deepEqual(read(),[]);
  console.log('PASS rollback, reapply, legacy and device revoke');
}
try {
  run('initdb','-D',dir+'/db','--no-sync','--no-locale','-E','UTF8','--wal-segsize=1','-U','postgres');
  run('pg_ctl','-D',dir+'/db','-l',dir+'/pg.log','-o',`-F -k ${dir} -h '' -B 128 -N 12`,'-w','start');
  try {
    run('createdb','wheel_fixture'); console.log(sql('select version()'));
    await setup(); await check();
    console.log('Disposable disk KiB:',execFileSync('du',['-sk',dir],{encoding:'utf8'}).split('\t')[0]);
  } finally { run('pg_ctl','-D',dir+'/db','-m','immediate','-w','stop'); }
} finally { rmSync(dir,{recursive:true,force:true}); }
