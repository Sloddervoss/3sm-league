// Offline only. Input: synthetic pit-visit-v3.json emitted by --only-pit-visits.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { parseTelemetryV3Envelope } from '../functions/_shared/simhub.ts';
import { snapshotDto } from '../functions/_shared/simhubAggregates.ts';
import { createRoles, loadProductionClone } from './support/production-clone.mjs';

const raw = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
const normalized = snapshotDto(parseTelemetryV3Envelope(raw));
assert.equal(normalized.fuel.fuelLitres, 30);
assert.equal(normalized.pitVisits.length, 1);
assert.equal(normalized.pitVisits[0].laneSeconds, 50);
assert.equal(normalized.pitVisits[0].standingSeconds, 10);
assert.equal(normalized.pitVisits[0].stretchSeconds, 16);
const db = await PGlite.create();
const owner = '11111111-1111-4111-8111-111111111111';
const token = 'a'.repeat(64);
const one = async (query, params = []) => (await db.query(query, params)).rows[0];
try {
  await createRoles(db);
  await loadProductionClone(db, new URL('./fixtures/simhub-production-schema-20261121.sql.gz', import.meta.url));
  for (const migration of [
    '20261121121000_personal_pit_visits', '20261121122000_persist_pace_identity_guard',
    '20261125090000_pitwall_learning_pit_visits', '20261125093000_pitwall_pit_loss_learned_read',
    '20261125093000_pitwall_pit_loss_read', '20261125101500_pitwall_circuit_prior',
    '20261125113000_pitwall_learning_race_only', '20261216143500_personal_pit_loss_v2',
  ]) {
    await db.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8'));
  }
  await db.exec(`
    insert into auth.users(id) values ('${owner}');
    insert into public.simhub_devices(id,owner_user_id,token_hash,connector_id,device_name,device_status)
      values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','${owner}','${token}','test','Replay','active_unbound');
    insert into pitwall_learning.runtime_settings(id,capture_enabled,observation_enabled) values (1,true,true);
    insert into pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled)
      values ('${owner}',true,true,true,false);
    set request.jwt.claim.role='service_role';
  `);
  let sequence = 0;
  async function send(frame) {
    await db.exec(`update public.simhub_devices set last_seen_at=now()-interval '2 seconds'; set role service_role`);
    const capturedAt = new Date().toISOString();
    const dto = { ...normalized, observationPolicyRequested: true, ...frame, sequence: ++sequence, capturedAt };
    const reply = await one('select * from public.simhub_persist_v3($1,$2,$3,$4,$5::jsonb)',
      [token,dto.transportSessionId,sequence,capturedAt,JSON.stringify(dto)]);
    await db.exec('reset role');
    assert.equal(reply.result, 'accepted');
  }
  const fingerprint = () => one(`select md5(pg_get_functiondef(oid)) digest,proacl::text acl,proowner from pg_proc
    where oid='public.simhub_pace_identity_fill_v1(jsonb,jsonb)'::regprocedure`);
  const before = await fingerprint();
  const change = dir => db.exec(readFileSync(new URL(`../${dir}/20261219022000_personal_pit_loss_source.sql`, import.meta.url), 'utf8'));
  await change('migrations');
  assert.deepEqual(await fingerprint(), { ...before, digest: '9b13a7097050a8eba0f6a4389aa59580' });
  const count = async () => (await one('select count(*) n from pitwall_learning.pit_loss_v2')).n;
  const { identity, session, track } = normalized;
  const read = async uid => {
    await db.exec(`set role authenticated; set request.jwt.claim.role='authenticated'; set request.jwt.claim.sub='${uid}'`);
    const { result } = await one('select public.pitwall_pit_loss_learned_v2($1,$2,$3) result',
      [identity.carId, identity.trackId, identity.currentDriverId]);
    await db.exec(`reset role; set request.jwt.claim.role='service_role'; reset request.jwt.claim.sub`);
    return result;
  };
  await send({ pitVisits: null }); // PACE knows the previous track and car.
  for (const invalid of [
    { identity: { ...identity, trackId: null } },
    { identity: { ...identity, carId: null } },
    { session: { ...session, sessionState: 'parade_laps' } },
    { session: { ...session, isStartSequence: true } },
    { track: { ...track, onPitRoad: true } },
  ]) {
    await send(invalid);
    const { f } = await one('select v3_normalized f from public.simhub_telemetry_latest');
    assert.equal(f.sequence, sequence);
    assert.equal(f.identity.trackId, identity.trackId);
    assert.equal(f.identity.carId, identity.carId);
    assert.equal(f.pitVisits, undefined);
    assert.equal(await count(), 0);
  }
  for (const invalid of [
    { observationPolicyRequested: false },
    { session: { ...session, isInCar: false } },
    { session: { ...session, sessionType: 'Practice' } },
    { session: { ...session, sessionType: 'Offline Testing' } },
    { session: { ...session, observedSessionId: 'race-1' } },
    { pitVisits: [{ ...normalized.pitVisits[0], jumped: true }] },
  ]) {
    await send(invalid);
    assert.equal(await count(), 0);
  }
  await db.exec('update pitwall_learning.account_policy set personal_fit_enabled=false');
  await send({});
  assert.equal(await count(), 0);
  await db.exec('update pitwall_learning.account_policy set personal_fit_enabled=true');
  await send({});
  assert.equal(await count(), 1);
  await send({}); // retry is not a second stop
  assert.equal(await count(), 1);
  const result = await read(owner);
  assert.equal(result.source, 'insufficient');
  assert.equal(result.samples, 1);
  assert.equal(result.lastLaneSeconds, 50);
  assert.equal(result.lastStandingSeconds, 10);
  assert.equal(result.lossSeconds, null);
  assert.equal((await read('22222222-2222-4222-8222-222222222222')).source, 'none');
  await db.exec('update pitwall_learning.account_policy set serving_enabled=false');
  assert.equal((await read(owner)).source, 'none');
  await change('rollbacks');
  assert.deepEqual(await fingerprint(), before);
  assert.equal(await count(), 1);
  console.log('PASS Race → Edge DTO → persist → V2: 1 pair; no estimate; exclusions, ACL and rollback');
} finally {
  await db.close();
}
