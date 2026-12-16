// Offline: node --test supabase/tests/personal-pit-loss-v2.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const sql = path => readFile(new URL(`../${path}.sql`, import.meta.url), 'utf8');
const name = '20261216143500_personal_pit_loss_v2';
const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const device = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const visit = { entryPct: .998, exitPct: .1, laneSeconds: 42, standingSeconds: 12, stretchSeconds: 10, jumped: false, skipped: null };
const empty = { source: 'none', samples: 0, laneSeconds: null, standingSeconds: null, stretchSeconds: null,
  lossSeconds: null, lastLaneSeconds: null, lastStandingSeconds: null, lastLossSeconds: null };

test('persoonlijk pitverlies op de bestaande latest-upsert', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  const exec = s => db.exec(s);
  const one = async (s, args = []) => (await db.query(s, args)).rows[0];
  await exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create schema pitwall_learning;
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.uid',true),'')::uuid$$;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${owner}'),('${other}');
    create table public.simhub_devices(id uuid primary key,owner_user_id uuid,revoked_at timestamptz,expires_at timestamptz,
      device_status text not null,endurance_event_id uuid,endurance_team_id uuid,device_role text);
    insert into public.simhub_devices(id,owner_user_id,device_status) values ('${device}','${owner}','active_unbound');
    create table public.simhub_telemetry_latest(device_id uuid primary key, owner_user_id uuid, session_id text,
      sequence bigint, received_at timestamptz, current_driver_id text, car_id text, v3_normalized jsonb);
    grant select,insert,update on public.simhub_telemetry_latest to service_role;
    grant usage on schema pitwall_learning to service_role;
  `);
  await exec(await sql('migrations/20261025140000_simhub_active_unbound'));
  await assert.rejects(exec('update public.simhub_devices set revoked_at=now()'), {code:'23514'});
  const revokeDevice = ['public.simhub_devices','revoked_at',"now(),device_status='revoked'","null,device_status='active_unbound'"];
  // Echte v1-trigger en race-only functies, zonder de niet-gerelateerde fuel-worker.
  const evidence = await sql('migrations/20261111163052_pitwall_learning_evidence');
  const observation = await sql('migrations/20261112134500_pitwall_learning_observation_capture');
  await exec(evidence.slice(evidence.indexOf('CREATE TABLE pitwall_learning.runtime_settings'), evidence.indexOf('CREATE TABLE pitwall_learning.capture_batches')));
  await exec(observation.match(/ALTER TABLE pitwall_learning.runtime_settings\s+ADD COLUMN observation_enabled[^;]+;/)[0]);
  await exec(`insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled)
    values ('${owner}',true,true,true);
    update pitwall_learning.runtime_settings set capture_enabled=true,observation_enabled=true`);
  for (const migration of ['20261125090000_pitwall_learning_pit_visits','20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read','20261125101500_pitwall_circuit_prior']) await exec(await sql(`migrations/${migration}`));
  await assert.rejects(exec('update pitwall_learning.account_policy set policy_version=1'), {code:'23514',constraint:'account_policy_pooling_needs_p2'});
  const race = await sql('migrations/20261125113000_pitwall_learning_race_only');
  await exec(race.slice(race.indexOf('ALTER TABLE'), race.indexOf('CREATE OR REPLACE FUNCTION')) +
    race.slice(race.indexOf('CREATE OR REPLACE FUNCTION pitwall_learning.ingest_pit_visits'), race.indexOf('COMMENT ON FUNCTION')));
  const legacy = () => one(`select jsonb_agg(jsonb_build_array(pg_get_functiondef(oid),proacl) order by oid) as bodies from pg_proc where proname in
    ('pitwall_set_pooling','pitwall_pooling_state') or proname in
    ('pitwall_pit_loss_learned_v1','pitwall_pit_loss_v1','circuit_pit_loss','capture_pit_visits','ingest_pit_visits')`);
  const before = await legacy();
  await one(`select pitwall_learning.ingest_pit_visits($1,$2,'historisch',$3,'Race',now(),$4)`,
    [owner,device,JSON.stringify({currentDriverId:'123',carId:'GT',trackName:'Archief'}),JSON.stringify([visit])]);
  await exec(`alter default privileges grant execute on functions to anon,authenticated,service_role;
    alter default privileges grant all on tables to anon,authenticated,service_role`);
  await exec(await sql(`migrations/${name}`));
  const read = async (uid = owner, car = 'GT', track = 42, driver = '123') => {
    await exec(`set role authenticated; set test.uid='${uid}'`);
    try { return (await one('select public.pitwall_pit_loss_learned_v2($1,$2,$3) as result', [car, track, driver])).result; }
    finally { await exec('reset role'); }
  };
  let seq = 0;
  async function send(id, visits = [visit], { identity, session, uid = owner, ...root } = {}) {
    const frame = { protocolVersion: 3, sequence: ++seq, transportSessionId: `transport-${id}`, observationPolicyRequested: true,
      identity: { currentDriverId: '123', carId: 'GT', trackName: 'Circuit', trackConfig: '', trackId: 42, ...identity },
      session: { sessionType: 'Race', isInCar: true, observedSessionId: `sim-sub${id}-s2`, ...session }, pitVisits: visits, ...root };
    await exec('set role service_role');
    try {
      await db.query(`insert into public.simhub_telemetry_latest values ($1,$2,$3,$4,clock_timestamp(),$5,$6,$7)
        on conflict(device_id) do update set owner_user_id=excluded.owner_user_id, session_id=excluded.session_id,
        sequence=excluded.sequence,received_at=excluded.received_at,current_driver_id=excluded.current_driver_id,
        car_id=excluded.car_id,v3_normalized=excluded.v3_normalized`,
      [device,uid,`transport-${id}`,seq,frame.identity.currentDriverId,frame.identity.carId,JSON.stringify(frame)]);
    } finally { await exec('reset role'); }
  }
  async function pooling(uid, enabled) {
    await exec(`set role authenticated; set test.uid='${uid}'`);
    const result = enabled === undefined ? await one('select public.pitwall_pooling_state() result')
      : await one('select public.pitwall_set_pooling($1) result',[enabled]);
    await exec('reset role');
    return result.result;
  }
  const policy = uid => one('select * from pitwall_learning.account_policy where owner_user_id=$1',[uid]);
  await t.test('zonder beleid geen impliciete inschrijving of blokkade', async sub => {
    await exec('begin');
    sub.after(() => exec('rollback'));
    assert.deepEqual(await pooling('',true),{ok:false,reason:'unauthenticated'});
    assert.deepEqual(await pooling(other,null),{ok:false,reason:'missing_value'});
    assert.deepEqual(await pooling(other,false),{ok:true,poolingEnabled:false});
    assert.equal(await policy(other),undefined);
    assert.deepEqual(await pooling(other,true),{ok:false,reason:'missing_policy'});
    assert.equal(await policy(other),undefined);
    assert.deepEqual(await pooling(other),{source:'default',poolingEnabled:false});
  });
  await t.test('v1 opt-in verhoogt alleen de benodigde versie en laat persoonlijke rechten intact', async () => {
    await exec('begin');
    try {
      const untouched = await policy(owner);
      await exec(`insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled)
        values ('${other}',true,true,false,false)`);
      const initial = await policy(other);
      for (const [enabled,version] of [[false,1],[true,2],[false,2],[true,2]]) {
        assert.deepEqual(await pooling(other,enabled),{ok:true,poolingEnabled:enabled});
        assert.deepEqual(await policy(other),{...initial,policy_version:version,pooling_enabled:enabled,updated_by:other});
        assert.deepEqual(await pooling(other),{source:'policy',poolingEnabled:enabled});
      }
      assert.deepEqual(await policy(owner),untouched);
    } finally { await exec('rollback'); }
  });
  await t.test('zwakke sessies blijven buiten beide tabellen, ook bij geldige Race', async () => {
    await exec('begin');
    try {
      for (const observedSessionId of ['race-1',null,undefined,'sim-sub0-s2','sim-uid1-s12345'])
        await send(seq+400,[visit],{session:{observedSessionId}});
      const counts = () => one(`select (select count(*) from pitwall_learning.pit_visits where track='Circuit') v1,
        (select count(*) from pitwall_learning.pit_loss_v2) v2`);
      assert.deepEqual(await counts(),{v1:0,v2:0});
      for (const observedSessionId of ['sim-sub1-s2','sim-event3-s0','sim-uid2-s1234'])
        await send(seq+400,[visit],{session:{observedSessionId}});
      assert.deepEqual(await counts(),{v1:3,v2:3});
    } finally { await exec('rollback'); }
  });
  await t.test('ACL, lege historie en ontbrekende context', async () => {
    for (const role of ['anon','authenticated','service_role']) {
      for (const fn of ['public.pitwall_set_pooling(boolean)','public.pitwall_pooling_state()'])
        assert.deepEqual(await one(`select has_function_privilege($1,$2,'execute') allowed`,[role,fn]),{allowed:role!=='anon'});
      assert.deepEqual(await one(`select has_function_privilege($1,'pitwall_learning.guard_legacy_pit_visit()','execute') helper,
        bool_or(has_table_privilege($1,rel,'select')) exposed from unnest(array['pitwall_learning.pit_visit_grants',
        'pitwall_learning.eligible_pit_visits','pitwall_learning.pooled_pit_visits']) rel`,[role]),{helper:false,exposed:false});
      assert.deepEqual(await one(`select has_function_privilege($1,'public.pitwall_pit_loss_learned_v2(text,integer,text)','execute') rpc,
        has_function_privilege($1,'pitwall_learning.capture_pit_loss_v2()','execute') helper,
        has_table_privilege($1,'pitwall_learning.pit_loss_v2','select,insert,update,delete') raw`, [role]),
      {rpc: role === 'authenticated', helper: false, raw: false});
    }
    assert.deepEqual(await read(''), {...empty,source:'unauthenticated'});
    assert.deepEqual(await read(), empty);
    for (const args of [[''],['GT',0],['GT',null],['GT',42,' ']]) assert.deepEqual(await read(owner,...args), {...empty,source:'missing_context'});
  });
  await t.test('v1 bewaart alleen bruto; pooling en intrekking gelden ook bij lezen', async () => {
    const v1 = async uid => {
      await exec(`set role authenticated; set test.uid='${uid}'`);
      try { return (await one(`select public.pitwall_pit_loss_learned_v1('GT','Circuit') as result`)).result; }
      finally { await exec('reset role'); }
    };
    for (let i=300;i<306;i++) await send(i);
    await send(308,[visit],{observationPolicyRequested:false});
    await exec(`update pitwall_learning.pit_visits set stretch_seconds=20 where track='Circuit'`);
    const gross = () => one(`select count(*) n,count(stretch_seconds) stretches from pitwall_learning.pit_visits where track='Circuit'`);
    assert.deepEqual(await gross(),{n:6,stretches:0});
    assert.equal((await one(`select pitwall_learning.circuit_pit_loss('Archief') as result`)).result.samples,0);
    assert.equal((await read()).samples,6);
    assert.equal((await v1(owner)).laneSeconds,42);
    await exec('set role authenticated');
    try { assert.equal((await one(`select public.pitwall_pit_loss_v1('GT','Circuit','') as result`)).result.samples,6); }
    finally { await exec('reset role'); }
    assert.deepEqual((await v1(other)).circuit,{samples:6,stretches:0,source:'none',laneSeconds:42,standingSeconds:12,stretchSeconds:null,lossSeconds:null});
    const initial = await policy(owner);
    assert.deepEqual(await pooling(owner,false),{ok:true,poolingEnabled:false});
    assert.deepEqual(await policy(owner),{...initial,pooling_enabled:false,updated_by:owner});
    assert.equal((await v1(other)).circuit.samples,0);
    assert.equal((await read()).samples,6);
    await send(307);
    assert.deepEqual(await pooling(owner,true),{ok:true,poolingEnabled:true});
    assert.deepEqual(await policy(owner),{...initial,updated_by:owner});
    assert.equal((await v1(owner)).samples,7);
    assert.equal((await v1(other)).circuit.samples,6);
    for (const [table,field,off,on] of [revokeDevice,['public.simhub_devices','expires_at','now()','null'],
      ['pitwall_learning.runtime_settings','capture_enabled','false','true'],['pitwall_learning.account_policy','serving_enabled','false','true']]) {
      await exec(`update ${table} set ${field}=${off}`);
      await send(306);
      assert.equal((await v1(other)).circuit.samples,0);
      assert.equal((await v1(owner)).samples,0);
      await exec(`update ${table} set ${field}=${on}`);
      assert.equal((await v1(other)).circuit.samples,6);
    }
    await exec('set role service_role');
    try { assert.deepEqual(await one(`select pitwall_learning.ingest_pit_visits($1,$2,'direct',$3,'Race',now(),$4) n`,
      [owner,device,JSON.stringify({currentDriverId:'123',carId:'GT',trackName:'Circuit'}),JSON.stringify([visit])]),{n:1}); }
    finally { await exec('reset role'); }
    assert.deepEqual(await gross(),{n:8,stretches:0});
    await exec(`delete from pitwall_learning.pit_visits where track='Circuit'; delete from pitwall_learning.pit_loss_v2`);
  });
  await t.test('ongeldige frames leveren geen bewijs en blokkeren latest niet', async () => {
    for (const change of [{uid:other},{protocolVersion:2},{observationPolicyRequested:false},{transportSessionId:'other'},
      {ownerUserId:other},{deviceId:other},{sequence:0},{session:{sessionType:'Practice'}},{session:{isInCar:false}},
      ...[null,'','sim-s1','unknown'].map(observedSessionId=>({session:{observedSessionId}})),
      ...[0,-1,'42',1.2,2147483648,null].map(trackId=>({identity:{trackId}})),
      {identity:{carId:null}},{identity:{currentDriverId:' '}}]) await send(1,[visit],change);
    for (const change of [{jumped:true},{jumped:null},{skipped:'tow'},{entryPct:-1},{exitPct:1.1},{exitPct:.998},
      {standingSeconds:-1},{standingSeconds:45},{laneSeconds:'42'},{laneSeconds:301},{stretchSeconds:-1},{stretchSeconds:45}])
      await send(1,[{...visit,...change}]);
    for (const bad of [null,{},[],Array(51).fill(visit)]) await send(1,bad);
    assert.deepEqual(await one('select sequence from public.simhub_telemetry_latest'), {sequence:seq});
    assert.deepEqual(await one('select count(*) n from pitwall_learning.pit_loss_v2'), {n:0});
  });
  await t.test('bruto zonder stretch, retries en gescheiden scopes', async () => {
    await exec('delete from public.simhub_telemetry_latest'); // Ook INSERT zonder conflict.
    await send(2,[{...visit,stretchSeconds:null}]);
    assert.deepEqual(await read(), {...empty,source:'insufficient',lastLaneSeconds:42,lastStandingSeconds:12});
    await send(3,[visit,visit]); await send(3); await send(4,[visit],{session:{observedSessionId:'sim-sub3-s2'}});
    for (const identity of [{trackId:43},{carId:'GT2'},{currentDriverId:'456'}]) await send(5,[visit],{identity});
    assert.deepEqual(await read(other),empty);
    for (const args of [['GT',43,'123'],['GT2',42,'123'],['GT',42,'456']]) assert.equal((await read(owner,...args)).samples,1);
    assert.deepEqual(await read(), {...empty,source:'insufficient',samples:1,lastLaneSeconds:42,lastStandingSeconds:12});
  });
  await t.test('wrap, mediaan van gepaarde verschillen en afwijkende laatste stop', async () => {
    await send(6,[{...visit,entryPct:.002,laneSeconds:50,stretchSeconds:20}]);
    assert.equal((await read()).lossSeconds,null);
    await send(7,[{...visit,laneSeconds:80,standingSeconds:15,stretchSeconds:15}]);
    const learned = {source:'personal',samples:3,laneSeconds:50,standingSeconds:12,stretchSeconds:15,lossSeconds:32,
      lastLaneSeconds:80,lastStandingSeconds:15,lastLossSeconds:65};
    assert.deepEqual(await read(),learned);
    await send(8,[{...visit,exitPct:.3}]);
    assert.deepEqual(await read(),{...learned,lastLaneSeconds:42,lastStandingSeconds:12,lastLossSeconds:null});
    await send(81,[{...visit,laneSeconds:49,stretchSeconds:null}]);
    assert.deepEqual(await read(),{...learned,lastLaneSeconds:49,lastStandingSeconds:12,lastLossSeconds:null});
  });
  await t.test('intrekken blokkeert teruglezen en nieuwe opname', async () => {
    for (const [table,field,off,on] of [revokeDevice,['public.simhub_devices','expires_at','now()','null'],
      ['public.simhub_devices','owner_user_id',`'${other}'`,`'${owner}'`],['pitwall_learning.runtime_settings','capture_enabled','false','true'],
      ['pitwall_learning.runtime_settings','observation_enabled','false','true'],
      ...['capture_enabled','personal_fit_enabled','serving_enabled'].map(k=>['pitwall_learning.account_policy',k,'false','true']) ]) {
      await exec(`update ${table} set ${field}=${off}`); await send(9); assert.deepEqual(await read(),empty);
      await exec(`update ${table} set ${field}=${on}`); assert.equal((await read()).samples,3);
    }
    await exec('update pitwall_learning.account_policy set policy_version=3'); assert.deepEqual(await read(),empty);
  });
  await t.test('geen keten van telkens naburige pitpunten, geen verlopen bewijs', async () => {
    await send(70,[.994,.001,.008].map(entryPct=>({...visit,entryPct})));
    assert.deepEqual(await read(),{...empty,source:'insufficient',samples:2,lastLaneSeconds:42,lastStandingSeconds:12});
    await exec(`update pitwall_learning.account_policy set updated_at=now()-interval '200 days';
      update pitwall_learning.pit_loss_v2 set received_at=now()-interval '181 days'`);
    assert.deepEqual(await read(),empty);
  });
  await t.test('fout in optionele opslag breekt de bestaande upsert niet', async () => {
    await exec(`alter table pitwall_learning.pit_loss_v2 add constraint fault check (false) not valid`);
    await send(82);
    assert.equal((await one('select sequence from public.simhub_telemetry_latest')).sequence,seq);
    assert.deepEqual(await read(),empty);
    await exec(`alter table pitwall_learning.pit_loss_v2 drop constraint fault`);
  });
  await t.test('maximaal 50 recente bezoeken binnen de sleutel', async () => {
    for (let i=10;i<62;i++) await send(i,[{...visit,entryPct:.98+i/10000,exitPct:.1+i/10000,laneSeconds:i+20}]);
    assert.equal((await read()).samples,50);
    assert.deepEqual(await one(`select count(*) n,min(lane_seconds)::int oldest from pitwall_learning.pit_loss_v2
      where driver='123' and car='GT' and track_id=42`),{n:50,oldest:32});
  });
  if (process.env.PIT_VISITS_JSON) await t.test('geparseerde connectorbezoeken zonder veldconversie', async () => {
    const visits = JSON.parse(await readFile(process.env.PIT_VISITS_JSON,'utf8'));
    assert.ok(Array.isArray(visits) && visits.length && visits.some(v=>v.stretchSeconds>0));
    for (let i=100;i<103;i++) await send(i,visits,{identity:{trackId:99}});
    const result = await read(owner,'GT',99);
    assert.equal(result.source,'personal'); assert.equal(result.lastLaneSeconds,visits.at(-1).laneSeconds);
    assert.equal(result.lastStandingSeconds,visits.at(-1).standingSeconds);
    if (visits.length===1) assert.equal(result.lossSeconds,+((visits[0].laneSeconds-visits[0].stretchSeconds).toFixed(3)));
    console.log('Connector → SQL:',result);
  });
  await t.test('rollback behoudt v1 en latest', async () => {
    await exec(await sql(`rollbacks/${name}`));
    assert.deepEqual(await legacy(),before);
    assert.deepEqual(await one(`select stretch_seconds::int stretch from pitwall_learning.pit_visits where transport_session_id='historisch'`),{stretch:10});
    assert.deepEqual(await one(`select to_regclass('pitwall_learning.pit_loss_v2') raw,
      to_regprocedure('public.pitwall_pit_loss_learned_v2(text,integer,text)') rpc,
      to_regprocedure('pitwall_learning.capture_pit_loss_v2()') helper`),{raw:null,rpc:null,helper:null});
    await send(200); assert.equal((await one('select sequence from public.simhub_telemetry_latest')).sequence,seq);
    assert.deepEqual(await one(`select stretch_seconds::int stretch from pitwall_learning.pit_visits where transport_session_id='transport-200'`),{stretch:10});
  });
});
