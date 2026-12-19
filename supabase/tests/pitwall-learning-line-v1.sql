-- psql -X -v ON_ERROR_STOP=1 -f ... on disposable T13-S1 (through PRE,
-- observation_capture and observation_v2_capture). No persistent changes.
\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database() NOT LIKE 'pitwall_learning%' OR inet_server_addr() IS NOT NULL
     OR current_setting('listen_addresses') <> '' THEN
    RAISE EXCEPTION 'isolated learning rehearsal only';
  END IF;
END $$;
SET LOCAL request.jwt.claim.role = 'service_role';
SET LOCAL plpgsql.check_asserts = on;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
CREATE FUNCTION pg_temp.line_lap() RETURNS jsonb LANGUAGE sql AS $$
  SELECT '{"summaryUid":"44444444-0000-4000-8000-000000000011","summaryId":"line-11",
    "segmentId":"segment-1","observedSessionId":"session-1","lapNumber":11,
    "startedAt":"2026-11-12T10:00:00.000Z","endedAt":"2026-11-12T10:01:30.000Z",
    "aggregationVersion":1,"recordRevision":1,"complete":false,"pitLap":false,"driverChanged":false,
    "observation":{"version":2,"capture":{"deviceId":"d0000000-0000-4000-8000-0000000000a1"},
    "interval":{"firstSampleAt":"2026-11-12T10:00:00.000Z","lastSampleAt":"2026-11-12T10:01:30.000Z",
    "samples":1801,"maxGapSeconds":0.05,"unknownSeconds":0,"edgeBeforeSeconds":0,"edgeAfterSeconds":0},
    "driverNameContinuity":{"value":"unchanged"},
    "fuelQuality":{"pitRoad":false,"refuel":false,"resetOrTow":false,"driverId":"driver-1","driverChanged":false},
    "lineV1":{"sessionType":"Race","startMs":90000,"endMs":180000,"startGapMs":50,"endGapMs":50,
    "regime":"free","startMl":50000,"endMl":47000,"coastMs":1200}}}'::jsonb
$$;
CREATE FUNCTION pg_temp.send_lap(l jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.simhub_persist_measurement_batch('d0000000-0000-4000-8000-0000000000a1',
    'session-1',NULL,jsonb_build_array(l))->'laps'
$$;
CREATE FUNCTION pg_temp.reject_line(l jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF l ? 'observation' THEN
    ASSERT public.simhub_observation_v1_valid(l->'observation') IS FALSE;
  END IF;
  ASSERT pg_temp.send_lap(l)#>>'{rejected,0,reason}' = 'observation_invalid';
  ASSERT public.simhub_apply_lap_row(l || '{"device_id":"d0000000-0000-4000-8000-0000000000a1"}')
    = 'rejected:observation_invalid';
END $$;
CREATE TEMP TABLE before_line AS SELECT oid, pg_get_functiondef(oid) AS def, proacl FROM pg_proc
  WHERE proname IN ('simhub_observation_row_disposition','simhub_observation_v1_valid');
\ir ../migrations/20261219184500_line_v1.sql
SET LOCAL ROLE service_role;
DO $$
DECLARE
  l jsonb := pg_temp.line_lap(); o jsonb := l->'observation'; b jsonb := o->'lineV1';
  minimal jsonb := b - ARRAY['startMl','endMl','coastMs'];
  k text; v jsonb; proc regprocedure;
BEGIN
  ASSERT public.simhub_observation_v1_valid(o);
  ASSERT public.simhub_line_v1_ready() IS TRUE;
  FOREACH proc IN ARRAY ARRAY['public.simhub_line_v1_ready()'::regprocedure,
    'public.simhub_observation_v1_valid(jsonb)'::regprocedure,
    'public.simhub_observation_row_disposition(jsonb,uuid)'::regprocedure] LOOP
    ASSERT NOT has_function_privilege('anon',proc,'EXECUTE');
    ASSERT NOT has_function_privilege('authenticated',proc,'EXECUTE');
    ASSERT has_function_privilege('service_role',proc,'EXECUTE');
  END LOOP;
  ASSERT pg_temp.send_lap(l)#>>'{rejected,0,reason}' = 'observation_unavailable';
  ASSERT public.simhub_observation_row_disposition(l,gen_random_uuid()) = 'observation_device_mismatch';
  ASSERT public.simhub_observation_v1_valid(o - 'lineV1');
  ASSERT public.simhub_observation_v1_valid((o - 'lineV1' - 'fuelQuality') || '{"version":1}');
  FOREACH v IN ARRAY ARRAY[minimal, minimal || '{"sessionType":"Practice","regime":"traffic","startGapMs":1,"endGapMs":250,"startMs":0,"endMs":1000,"coastMs":1000}',
    minimal || '{"sessionType":"Offline Testing","regime":"caution","startMl":200,"endMl":0}',
    b || '{"startMs":2145683647,"endMs":2147483647,"regime":"unknown","startMl":250000,"endMl":235000,"coastMs":0}'] LOOP
    ASSERT public.simhub_observation_v1_valid(jsonb_set(o,'{lineV1}',v));
  END LOOP;
  RAISE NOTICE 'PASS service ACL, legacy, observation switch, device, boundaries';
END $$;
RESET ROLE;
UPDATE pitwall_learning.runtime_settings SET observation_enabled=true,capture_enabled=true,worker_enabled=true WHERE id=1;
-- Schema capability never overrides account capture. A valid in-flight lap
-- can still receive its normal storage ACK, but must not enter learning.
SAVEPOINT policy_off;
UPDATE pitwall_learning.account_policy SET capture_enabled=false
  WHERE owner_user_id='a0000000-0000-4000-8000-0000000000b1';
SET LOCAL ROLE service_role;
DO $$ DECLARE reply record; BEGIN
  SELECT * INTO STRICT reply FROM public.simhub_persist_v3(
    repeat('a',64),'session-1',1,now(),'{}'::jsonb,NULL,NULL,
    jsonb_build_array(pg_temp.line_lap(),jsonb_set(pg_temp.line_lap() ||
      '{"summaryUid":"44444444-0000-4000-8000-000000000014","summaryId":"line-14","lapNumber":14}',
      '{observation,lineV1,regime}','null')));
  ASSERT reply.result='accepted';
  ASSERT reply.measurement_ack#>>'{laps,accepted,0,id}' = pg_temp.line_lap()->>'summaryUid';
  ASSERT reply.measurement_ack#>>'{laps,rejected,0,reason}' = 'observation_invalid';
END $$;
RESET ROLE;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT FROM pitwall_learning.capture_batches WHERE payload @>
    jsonb_build_array(jsonb_build_object('source_uid',pg_temp.line_lap()->>'summaryUid')));
  ASSERT NOT EXISTS (SELECT FROM public.simhub_lap_summaries WHERE summary_uid='44444444-0000-4000-8000-000000000014');
  RAISE NOTICE 'PASS persist_v3 mixed frame and disabled account capture';
END $$;
ROLLBACK TO policy_off;
SET LOCAL ROLE service_role;
DO $$
DECLARE
  l jsonb := pg_temp.line_lap(); b jsonb := l#>'{observation,lineV1}'; k text; v jsonb;
BEGIN
  PERFORM pg_temp.reject_line(jsonb_set(l #- '{observation,fuelQuality}','{observation,version}','1'));
  PERFORM pg_temp.reject_line((l - 'observation') || jsonb_build_object('lineV1',b));
  FOREACH v IN ARRAY ARRAY['1'::jsonb,'3','null','"2"'] LOOP
    PERFORM pg_temp.reject_line(jsonb_set(l,'{observation,version}',v));
  END LOOP;
  PERFORM pg_temp.reject_line(l #- '{observation,version}');
  PERFORM pg_temp.reject_line(l #- '{observation,fuelQuality,driverChanged}');
  PERFORM pg_temp.reject_line(jsonb_set(l,'{observation,extra}','null'));
  FOR k IN SELECT jsonb_object_keys(b) LOOP
    IF k <> 'coastMs' THEN PERFORM pg_temp.reject_line(l #- ARRAY['observation','lineV1',k]); END IF;
    FOREACH v IN ARRAY ARRAY['null'::jsonb,'true','[]','{}','"50"','1.25','-1','2147483648'] LOOP
      PERFORM pg_temp.reject_line(jsonb_set(l,ARRAY['observation','lineV1',k],v));
    END LOOP;
  END LOOP;
  FOREACH v IN ARRAY ARRAY['null'::jsonb,'[]','true','{}',b || '{"extra":null}', b || '{"regime":"Free"}',
    b || '{"sessionType":"Race "}',b || '{"startGapMs":0}',b || '{"endGapMs":251}',
    b || '{"endMs":90999}',b || '{"endMs":1890001}',b || '{"coastMs":90001}',
    b || '{"startMl":47199}',b || '{"endMl":34999}',b || '{"startMl":250001,"endMl":249000}'] LOOP
    PERFORM pg_temp.reject_line(jsonb_set(l,'{observation,lineV1}',v));
  END LOOP;
  ASSERT pg_temp.send_lap(l)#>>'{accepted,0,id}' = l->>'summaryUid';
  ASSERT pg_temp.send_lap(l)#>>'{duplicates,0,id}' = l->>'summaryUid';
  l := jsonb_set(l,'{observation,lineV1,coastMs}','1201');
  ASSERT pg_temp.send_lap(l)#>>'{rejected,0,reason}' = 'revision_conflict';
  ASSERT pg_temp.send_lap(l || '{"recordRevision":2}')#>>'{superseded,0,id}' = l->>'summaryUid';
  ASSERT pg_temp.send_lap(pg_temp.line_lap())#>>'{rejected,0,reason}' = 'stale_revision';
  RAISE NOTICE 'PASS strict validator, batch + direct, duplicate, conflict, update, stale';
END $$;
RESET ROLE;
DO $$
DECLARE j jsonb; l public.simhub_lap_summaries; n integer := 0;
BEGIN
  FOR j IN SELECT jsonb_array_elements(pitwall_learning.claim_jobs(20,60)) LOOP
    IF j->>'kind' = 'materialize_capture_batch' THEN
      ASSERT pitwall_learning.materialize_capture_batch((j->>'job_id')::uuid,(j->>'lease_token')::uuid)->>'ok' = 'true';
    END IF;
  END LOOP;
  SELECT * INTO STRICT l FROM public.simhub_lap_summaries WHERE summary_uid=(pg_temp.line_lap()->>'summaryUid')::uuid;
  ASSERT l.content_hash = public.simhub_lap_row_hash_v2(l);
  ASSERT l.observation = jsonb_set(pg_temp.line_lap()->'observation','{lineV1,coastMs}','1201');
  CREATE TEMP TABLE retained AS SELECT * FROM pitwall_learning.source_revisions WHERE source_uid=l.summary_uid;
  ASSERT (SELECT count(*)=2 AND count(DISTINCT content_hash)=2 FROM retained);
  FOR n IN 1..2 LOOP
    l.record_revision := n;
    l.observation := jsonb_set(l.observation,'{lineV1,coastMs}',to_jsonb(1199+n));
    ASSERT EXISTS (SELECT FROM retained r WHERE r.record_revision=n AND r.content_hash=public.simhub_lap_row_hash_v2(l)
      AND r.payload->'observation'=l.observation AND r.owner_user_id='a0000000-0000-4000-8000-0000000000b1');
  END LOOP;
  RAISE NOTICE 'PASS INSERT and UPDATE materialized with matching hash, payload and owner';
END $$;
\ir ../rollbacks/20261219184500_line_v1.sql
DO $$ BEGIN
  ASSERT to_regprocedure('public.simhub_line_v1_ready()') IS NULL;
  ASSERT NOT EXISTS (SELECT FROM before_line b LEFT JOIN pg_proc p USING(oid)
    WHERE b.def IS DISTINCT FROM pg_get_functiondef(p.oid) OR b.proacl IS DISTINCT FROM p.proacl);
  ASSERT pg_temp.send_lap(pg_temp.line_lap())#>>'{rejected,0,reason}' = 'observation_invalid';
  ASSERT pg_temp.send_lap((pg_temp.line_lap() #- '{observation,lineV1}') ||
    '{"summaryUid":"44444444-0000-4000-8000-000000000012","summaryId":"legacy-12","lapNumber":12}')#>>'{accepted,0,id}'
    = '44444444-0000-4000-8000-000000000012';
END $$;
\ir ../migrations/20261219184500_line_v1.sql
DO $$ BEGIN
  ASSERT pg_temp.send_lap(jsonb_set(pg_temp.line_lap(),'{observation,lineV1,coastMs}','1201') || '{"recordRevision":2}')
    #>>'{duplicates,0,id}' = pg_temp.line_lap()->>'summaryUid';
  ASSERT NOT EXISTS (TABLE retained EXCEPT TABLE pitwall_learning.source_revisions);
  RAISE NOTICE 'PASS rollback restores definitions, ACLs and .11 writes; forward retains revisions';
END $$;
ROLLBACK;
