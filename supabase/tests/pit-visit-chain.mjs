// From repo root, with dependencies and Edge SDK already cached:
// dotnet build tools/simhub-plugin/3SM.EnduranceConnector.DiagnosticsTests -p:RestoreSources="$PWD" -p:NuGetAudit=false
// deno run --cached-only --no-lock --deny-net --allow-env --allow-read --allow-sys --allow-write --allow-run=dotnet supabase/tests/pit-visit-chain.mjs
// Disposable PGlite, synthetic ticks, schema-only clone and auth claim fixtures.
// Deno.serve and SDK fetch are process-local transports, not HTTP/PostgREST.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createRoles, loadProductionClone } from './support/production-clone.mjs';
import { pitVisitCapability } from '../functions/simhub-ingest-v3/pitVisitCapability.ts';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const owner = randomUUID(), device = randomUUID(), token = randomUUID();
const db = await PGlite.create();
const rows = async (q,args=[]) => (await db.query(q,args)).rows;
async function asRole(role,q,args) {
  await db.exec(`set role ${role}; set request.jwt.claim.role='${role}'`);
  try { return await rows(q,args); } finally { await db.exec('reset role'); }
}
const grant = async () => (await asRole('service_role',
  'select public.simhub_pit_visit_grant_v1($1) v',[sha(token)]))[0].v;

async function setup() {
  await createRoles(db);
  await loadProductionClone(db,new URL('./fixtures/simhub-production-schema-20261121.sql.gz',import.meta.url));
  await db.exec('create role pitwall_learning_worker');
  for (const migration of [
    '20261121121000_personal_pit_visits','20261121122000_persist_pace_identity_guard',
    '20261125090000_pitwall_learning_pit_visits','20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read','20261125101500_pitwall_circuit_prior',
    '20261125113000_pitwall_learning_race_only','20261216143500_personal_pit_loss_v2',
    '20261216150000_admin_intelligence_v1','20261219022000_personal_pit_loss_source',
    '20261219030000_simhub_update_policy','20261219163000_pit_visit_v1',
  ]) await db.exec(await Deno.readTextFile(new URL(`../migrations/${migration}.sql`,import.meta.url)));
  await db.exec(`set request.jwt.claim.sub='${owner}';
    insert into auth.users(id) values ('${owner}');
    insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      values ('${device}','${owner}','${sha(token)}','test','Replay','active_unbound');
    insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled) values (1,true,true);
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled,updated_at)
      values ('${owner}',true,true,true,false,date_trunc('second',now())-interval '1 day'+interval '123456 microseconds');`);
}

const calls = [];
let afterLookup;
async function transport(input,init) {
  const req = new Request(input,init);
  const url = new URL(req.url);
  assert.equal(url.origin,'https://offline.invalid');
  if (req.method === 'GET' && url.pathname === '/rest/v1/simhub_ingest_devices') {
    assert.equal(url.searchParams.get('select'),'revoked_at,expires_at,minimum');
    const hash = url.searchParams.get('token_hash');
    assert.ok(hash === `eq.${sha(token)}`);
    const lookup = await asRole('service_role',
      'select revoked_at,expires_at,minimum from public.simhub_ingest_devices where token_hash=$1',[hash.slice(3)]);
    if (afterLookup) {
      await afterLookup(lookup);
      afterLookup = undefined;
    }
    return Response.json(lookup);
  }
  assert.equal(req.method,'POST');
  assert.equal(url.pathname,'/rest/v1/rpc/simhub_store_pit_visit_v1');
  const params = await req.json();
  assert.deepEqual(Object.keys(params).sort(),['p_token_hash','p_visit']);
  const [{v}] = await asRole('service_role',
    'select public.simhub_store_pit_visit_v1(p_token_hash=>$1,p_visit=>$2) v',
    [params.p_token_hash,JSON.stringify(params.p_visit)]);
  calls.push({visit:params.p_visit,reply:v});
  return Response.json(v);
}

let handler, first, saved;
async function run(dir,phase) {
  // Only the surrounding ingest-v3 202 envelope is a fixture.
  const policy = { captureAllowed:true, policyVersion:1 };
  const pitVisitsV1 = await pitVisitCapability(policy,device,owner,async () => ({data:await grant(),error:null}));
  assert.ok(pitVisitsV1?.policyUpdatedAt.endsWith('.123456Z'));
  const observation = {enabled:true,available:true,mode:'on',policy,pitVisitsV1,identity:{deviceId:device,ownerUserId:owner}};
  const project = '3SM.EnduranceConnector.DiagnosticsTests';
  const child = spawn('dotnet',[`tools/simhub-plugin/${project}/bin/Debug/net8.0/${project}.dll`,
    '--pit-visit-bridge',dir,phase],{stdio:['pipe','pipe','inherit']});
  const exit = once(child,'exit');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const send = v => child.stdin.write(JSON.stringify(v)+'\n');
  const receive = async () => {
    const {value,done} = await lines.next();
    assert.ok(!done,`${phase}: missing C# message`);
    return JSON.parse(value);
  };
  try {
    send({key:`${device}/${owner}/1`,token,grant:{accepted:true,observation}});
    const capture = phase === 'retry' ? first : Buffer.from((await receive()).capture,'base64');
    if (phase === 'lost') first = capture;
    const wire = await receive();
    const body = Buffer.from(wire.body,'base64');
    assert.ok(capture.equals(body),'serializer/journal bytes differ');
    assert.equal(wire.url,'https://relay.invalid/functions/v1/simhub-pit-visits-v1');
    assert.equal(wire.method,'POST');
    assert.equal(wire.encoding,'');
    assert.ok(wire.authorization === `Bearer ${token}`);
    const visit = JSON.parse(body.toString('utf8'));
    assert.equal(visit.policyUpdatedAt,pitVisitsV1.policyUpdatedAt);
    if (phase === 'deny') {
      assert.notEqual(visit.visitUid,saved.visit_uid);
      await db.exec('update pitwall_learning.account_policy set serving_enabled=false');
      assert.equal(await grant(),null);
    }
    const request = new Request(wire.url,{method:wire.method,body,
      headers:{authorization:wire.authorization,'content-type':wire.type}});
    const edge = Buffer.from(await request.clone().arrayBuffer());
    assert.ok(edge.equals(capture),'Edge bytes differ');
    const response = await handler(request);
    const reply = Buffer.from(await response.arrayBuffer());
    const expected = phase === 'deny' ? {error:'policy_denied'} :
      {stored:true,visitUid:visit.visitUid,revision:1,result:phase === 'lost' ? 'inserted' : 'duplicate'};
    assert.equal(response.status,phase === 'deny' ? 403 : 200);
    assert.deepEqual(JSON.parse(reply.toString()),expected);
    assert.ok(isDeepStrictEqual(calls.splice(0),[{visit,reply:expected}]),'expected exactly one matching store RPC');
    // Independent statement after RPC commit, before releasing any response.
    const stored = await rows('select * from pitwall_learning.pit_loss_v2');
    assert.equal(stored.length,1);
    if (phase === 'lost') {
      saved = stored[0];
      assert.ok(isDeepStrictEqual(saved.visit_body,visit),'SQL JSONB differs from serializer');
      assert.equal(saved.visit_uid,visit.visitUid);
      assert.equal(Number(saved.stretch_seconds),16);
    } else assert.ok(isDeepStrictEqual(stored,[saved]),'stored row changed');
    const [{v}] = await asRole('authenticated',
      'select public.pitwall_pit_loss_learned_v2($1,$2,$3) v',[visit.carId,visit.trackId,visit.currentDriverId]);
    assert.equal(v.source,phase === 'deny' ? 'none' : 'insufficient');
    assert.equal(v.samples,phase === 'deny' ? 0 : 1);
    assert.equal(v.lossSeconds,null);
    if (phase !== 'deny') assert.deepEqual([v.lastLaneSeconds,v.lastStandingSeconds],[50,10]);
    if (phase === 'lost') {
      child.kill('SIGKILL');
      assert.equal((await exit)[1],'SIGKILL');
    } else {
      send({status:response.status,body:reply.toString('base64')});
      assert.deepEqual(await exit,[0,null]);
    }
    console.log(phase,edge.length,'capture=HTTP=Edge',sha(edge),response.status,expected.result ?? expected.error,
      'rows',stored.length,'V2',v.samples,v.source,phase === 'lost' ? 'SIGKILL before ACK' : 'journal empty');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}

async function checkWindowAndHold() {
  const original = saved.visit_body;
  const fresh = {...original,visitUid:randomUUID()};
  async function send(visit,status,error) {
    const expected = error ? {error} : {stored:true,visitUid:visit.visitUid,revision:1,result:'inserted'};
    const response = await handler(new Request('https://relay.invalid/functions/v1/simhub-pit-visits-v1',{
      method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(visit),
    }));
    assert.equal(response.status,status);
    assert.deepEqual(await response.json(),expected);
    assert.deepEqual(calls.splice(0),[{visit,reply:expected}]);
    console.log('Edge + SQL',status,error ?? 'inserted');
  }
  afterLookup = async lookup => {
    assert.equal(lookup[0].minimum,null);
    await db.query(`insert into simhub_updates.holds values ($1,'99.0.0.0')`,[device]);
  };
  await send(fresh,426,'connector_update_required');
  assert.equal(afterLookup,undefined);
  assert.deepEqual(await rows('select * from pitwall_learning.pit_loss_v2'),[saved]);
  await db.exec('delete from simhub_updates.holds');
  await db.exec('begin');
  try {
    for (let i=1;i<50;i++) {
      const [{v}] = await asRole('service_role','select public.simhub_store_pit_visit_v1($1,$2) v',
        [sha(token),JSON.stringify({...original,visitUid:randomUUID()})]);
      assert.equal(v.result,'inserted');
    }
    const earlier = flank => ({...flank,capturedAt:new Date(Date.parse(flank.capturedAt)-600000).toISOString().replace('Z','000Z')});
    const old = {...original,visitUid:randomUUID(),entry:earlier(original.entry),exit:earlier(original.exit)};
    await send(old,422,'visit_out_of_window');
    assert.equal((await grant()).policyUpdatedAt,original.policyUpdatedAt);
    await send(fresh,200);
    assert.deepEqual(await rows('select visit_uid from pitwall_learning.pit_loss_v2 where visit_uid in ($1,$2)',
      [old.visitUid,fresh.visitUid]),[{visit_uid:fresh.visitUid}]);
  } finally { await db.exec('rollback'); }
}

const dir = await Deno.makeTempDir();
try {
  await setup();
  Deno.env.set('SUPABASE_URL','https://offline.invalid');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY',randomUUID());
  Deno.env.set('SIMHUB_PIT_VISITS_V1_ENABLED','true');
  globalThis.fetch = transport;
  Deno.serve = fn => { handler = fn; };
  await import('../functions/simhub-pit-visits-v1/index.ts');
  for (const phase of ['lost','retry','deny']) {
    await run(dir,phase);
    if (phase === 'retry') await checkWindowAndHold();
  }
} finally {
  await db.close();
  await Deno.remove(dir,{recursive:true});
}
