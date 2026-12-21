// bash supabase/tests/factchain/run.sh. Synthetic data, private pipes, no sockets.
// Deno.serve and SDK fetch are transport adapters, not a live gateway/PostgREST.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createRoles, loadProductionClone } from '../support/production-clone.mjs';
import { pitVisitCapability } from '../../functions/simhub-ingest-v3/pitVisitCapability.ts';

const [dll, dir] = Deno.args;
const owner = randomUUID(), device = randomUUID(), token = randomUUID();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const db = await PGlite.create();
async function setup() {
  await createRoles(db);
  await loadProductionClone(db,new URL('../fixtures/simhub-production-schema-20261121.sql.gz',import.meta.url));
  await db.exec('create role pitwall_learning_worker');
  for (const migration of [
    '20261121121000_personal_pit_visits','20261121122000_persist_pace_identity_guard',
    '20261125090000_pitwall_learning_pit_visits','20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read','20261125101500_pitwall_circuit_prior',
    '20261125113000_pitwall_learning_race_only','20261216143500_personal_pit_loss_v2',
    '20261216150000_admin_intelligence_v1','20261219022000_personal_pit_loss_source',
    '20261219030000_simhub_update_policy','20261219163000_pit_visit_v1',
  ]) await db.exec(await Deno.readTextFile(new URL(`../../migrations/${migration}.sql`,import.meta.url)));
  await db.exec(`set request.jwt.claim.sub='${owner}';
    insert into auth.users(id) values ('${owner}');
    insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      values ('${device}','${owner}','${sha(token)}','test','Replay','active_unbound');
    insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled) values (1,true,true);
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled,updated_at)
      values ('${owner}',true,true,true,false,date_trunc('second',now())-interval '1 day'+interval '123456 microseconds');`);
  // Replay starts two minutes ago. Model an already paired, authorized account,
  // not a new account whose admission cutoff correctly rejects that history.
  await db.exec(await Deno.readTextFile(new URL('../../migrations/20261219213000_pit_facts_v1.sql',import.meta.url)));
}
async function query(role,sql,args) {
  await db.exec(`set role ${role}; set request.jwt.claim.role='${role}'`);
  try { return (await db.query(sql,args)).rows; } finally { await db.exec('reset role'); }
}
const grant = async () => (await query('service_role',
  'select public.simhub_pit_visit_grant_v1($1) v',[sha(token)]))[0].v;
const calls = [];
async function transport(input,init) {
  const req = new Request(input,init);
  const url = new URL(req.url);
  assert.equal(url.origin,'https://offline.invalid');
  if (req.method === 'GET') {
    assert.equal(url.pathname,'/rest/v1/simhub_ingest_devices');
    assert.equal(url.searchParams.get('select'),'revoked_at,expires_at,minimum');
    assert.ok(url.searchParams.get('token_hash') === `eq.${sha(token)}`);
    return Response.json(await query('service_role',
      'select revoked_at,expires_at,minimum from public.simhub_ingest_devices where token_hash=$1',[sha(token)]));
  }
  assert.equal(req.method,'POST');
  const route = url.pathname === '/rest/v1/rpc/simhub_store_pit_visit_v1' ? 'visit' : 'fact';
  const rpc = `simhub_store_pit_${route}_v1`, arg = `p_${route}`;
  assert.equal(url.pathname,`/rest/v1/rpc/${rpc}`);
  const params = await req.json();
  assert.deepEqual(Object.keys(params).sort(),[arg,'p_token_hash'].sort());
  assert.ok(params.p_token_hash === sha(token));
  const [{v}] = await query('service_role',`select public.${rpc}(p_token_hash=>$1,${arg}=>$2) v`,
    [params.p_token_hash,JSON.stringify(params[arg])]);
  calls.push({route,payload:params[arg],reply:v});
  return Response.json(v);
}

const handlers = {}, bytes = {}, receipts = {};
let visit, saved;
// Read independently after each commit and BEFORE returning any ACK to .NET.
async function checkStorage(kind,payload,result) {
  const rows = (await db.query('select * from pitwall_learning.pit_loss_v2')).rows;
  if (kind === 'visit') {
    assert.equal(rows.length,1);
    saved = rows[0];
    assert.equal(saved.visit_uid,visit.visitUid);
    assert.deepEqual(saved.visit_body,visit);
    assert.equal(saved.stop_v1,null);
    assert.equal(saved.gate_v1,null);
  } else if (result === 'inserted') {
    saved = {...saved,[`${kind}_v1`]:payload};
  } else if (result === 'policy_denied') {
    saved = {...saved,stop_v1:null,gate_v1:null};
  }
  assert.deepEqual(rows,saved ? [saved] : []);
  const [{v}] = await query('authenticated','select public.pitwall_pit_loss_learned_v2($1,$2,$3) v',
    [visit.carId,visit.trackId,visit.currentDriverId]);
  const visible = saved && result !== 'policy_denied';
  assert.equal(v.samples,visible ? 1 : 0);
  assert.equal(v.source,visible ? 'insufficient' : 'none');
  assert.equal(v.lossSeconds,null);
  if (visible) assert.deepEqual([v.lastLaneSeconds,v.lastStandingSeconds],[50,10]);
  return `rows=${rows.length} samples=${v.samples}`;
}

async function run(phase) {
  // Ingest envelope fixture with the actual grant lookup and capability validator.
  const policy = {captureAllowed:true,policyVersion:1};
  const pitVisitsV1 = await pitVisitCapability(policy,device,owner,async () => ({data:await grant(),error:null}));
  assert.ok(pitVisitsV1?.policyUpdatedAt.endsWith('.123456Z'));
  const observation = {enabled:true,available:true,mode:'on',policy,pitVisitsV1,identity:{deviceId:device,ownerUserId:owner}};
  const child = spawn('dotnet',[dll,dir,phase],{stdio:['pipe','pipe','inherit']});
  const exit = once(child,'exit');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const send = v => child.stdin.write(JSON.stringify(v)+'\n');
  async function receive() {
    const {value,done} = await lines.next();
    assert.ok(!done,`${phase}: missing C# message`);
    return JSON.parse(value);
  }
  async function post(kind,result,deliver = `${kind}:${result}`) {
    const wire = await receive();
    const body = Buffer.from(wire.body,'base64');
    assert.ok(body.equals(bytes[kind]),`${kind}: journal differs from original codec bytes`);
    const route = kind === 'visit' ? 'visit' : 'fact';
    assert.equal(wire.url,`https://relay.invalid/functions/v1/simhub-pit-${route}s-v1`);
    assert.equal(wire.method,'POST');
    assert.equal(wire.encoding,'');
    assert.ok(wire.authorization === `Bearer ${token}`);
    const payload = JSON.parse(body.toString());
    assert.equal(payload.policyUpdatedAt,pitVisitsV1.policyUpdatedAt);
    assert.equal(payload.visitUid,visit.visitUid);
    if (route === 'fact') assert.equal(payload.kind,kind);
    if (result === 'policy_denied') {
      await db.exec('update pitwall_learning.account_policy set serving_enabled=false');
      assert.equal(await grant(),null);
    }
    const request = new Request(wire.url,{method:wire.method,body,
      headers:{authorization:wire.authorization,'content-type':wire.type}});
    assert.ok(Buffer.from(await request.clone().arrayBuffer()).equals(bytes[kind]));
    const response = await handlers[route](request);
    const reply = Buffer.from(await response.arrayBuffer());
    const status = result === 'policy_denied' ? 403 : result === 'parent_pending' ? 503 : 200;
    const expected = status !== 200 ? {error:result} : {stored:true,visitUid:visit.visitUid,revision:1,result,
      ...(route === 'fact' ? {kind} : {})};
    assert.equal(response.status,status);
    assert.deepEqual(JSON.parse(reply.toString()),expected);
    assert.deepEqual(calls.splice(0),[{route,payload,reply:expected}]);
    const state = await checkStorage(kind,payload,result);
    console.log(phase,kind,sha(body),status,result,state,'return:',deliver);
    receipts[`${kind}:${result}`] = {status:response.status,body:reply.toString('base64')};
    if (deliver === 'SIGKILL') {
      child.kill('SIGKILL');
      assert.equal((await exit)[1],'SIGKILL');
    } else {
      assert.ok(receipts[deliver]);
      send(receipts[deliver]);
    }
  }
  try {
    send({key:`${device}/${owner}/1`,token,legacy:{accepted:true,observation},parent:bytes.visit?.toString(),
      grant:{accepted:true,observation:{...observation,pitFactsV1:pitVisitsV1}}});
    if (phase === 'lost') {
      const capture = await receive();
      for (const kind of ['visit','stop','gate']) bytes[kind] = Buffer.from(capture[kind],'base64');
      visit = JSON.parse(bytes.visit.toString());
      assert.deepEqual(JSON.parse(bytes.stop.toString()).facts,{waitingSeconds:2,stallStandingSeconds:7,
        unknownStandingSeconds:1,fuelBeforeLitres:0,fuelAfterLitres:null});
      const gate = JSON.parse(bytes.gate.toString()).facts;
      assert.deepEqual([gate.quality,gate.pitSegmentSeconds,gate.normalSegmentSeconds,gate.referenceCount],['provisional',52,12,3]);
      await post('stop','parent_pending');
      await post('visit','inserted');
      await post('gate','inserted','SIGKILL');
    } else {
      await post('stop','inserted','gate:inserted');
      await post('gate','duplicate','stop:inserted');
      await post('stop','duplicate');
      await post('gate','duplicate','stop:duplicate');
      await post('gate','duplicate');
      await post('stop','policy_denied');
      assert.deepEqual(await exit,[0,null]);
      console.log('PASS: crossed ACKs retained; matching duplicates drained; revocation purged');
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}
try {
  await setup();
  Deno.env.set('SUPABASE_URL','https://offline.invalid');
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY',randomUUID());
  Deno.env.set('SIMHUB_PIT_VISITS_V1_ENABLED','true');
  Deno.env.set('SIMHUB_PIT_FACTS_V1_ENABLED','true');
  globalThis.fetch = transport;
  Deno.serve = fn => { handlers.visit = fn; };
  await import('../../functions/simhub-pit-visits-v1/index.ts');
  Deno.serve = fn => { handlers.fact = fn; };
  await import('../../functions/simhub-pit-facts-v1/index.ts');
  await run('lost');
  await run('retry');
} finally { await db.close(); }
