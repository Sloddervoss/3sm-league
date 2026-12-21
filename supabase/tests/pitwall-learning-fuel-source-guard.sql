-- psql -X -v ON_ERROR_STOP=1; empty disposable learning fixture only.
BEGIN;
SET LOCAL plpgsql.check_asserts = on;
DO $$ BEGIN
 IF EXISTS (SELECT FROM pitwall_learning.jobs) OR EXISTS (SELECT FROM auth.users) THEN
   RAISE EXCEPTION 'requires empty disposable fixture';
 END IF;
 ASSERT NOT has_function_privilege('pitwall_learning_worker','pitwall_learning.fuel_bound_route(pitwall_learning.source_revisions)','execute');
 ASSERT NOT has_function_privilege('authenticated','pitwall_learning.fuel_worker_server_source(uuid,uuid)','execute');
 ASSERT NOT EXISTS (SELECT FROM pg_proc p CROSS JOIN unnest(ARRAY['anon','authenticated','service_role','pitwall_learning_worker']) AS role_name
   WHERE pronamespace='pitwall_learning'::regnamespace AND proname IN ('fuel_keep_line','fuel_has_line','fuel_delivery_witness')
   AND has_function_privilege(role_name,p.oid,'execute'));
END $$;
UPDATE pitwall_learning.runtime_settings SET worker_enabled=true,capture_enabled=true,
 observation_enabled=true,fuel_collection_started_at=now()-interval '1 day';
CREATE FUNCTION pg_temp.seed(i integer, version text, requested boolean, mode text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
 u uuid:=md5('owner'||i)::uuid; d uuid:=gen_random_uuid();
 t timestamptz:=date_trunc('second',now())-interval '101 seconds';
 o jsonb; row_data jsonb; result text;
 cov jsonb:='{"sampleCount":1000,"maxGapSeconds":0.1,"validDurationSeconds":99.9}';
BEGIN
 INSERT INTO auth.users(id) VALUES(u);
 INSERT INTO pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,created_at,updated_at)
 VALUES(u,true,true,t-interval '1 hour',t-interval '1 hour');
 INSERT INTO public.simhub_devices(id,owner_user_id,device_status,paired_at,token_hash,connector_id,device_name)
 VALUES(d,u,'active_unbound',t-interval '1 hour',repeat(md5(d::text),2),'fixture'||i,'fixture'||i);
 INSERT INTO public.simhub_telemetry_latest(device_id,owner_user_id,connector_version,session_id,received_at,captured_at,
  sequence,connector_id,simhub_version,game,telemetry,v3_normalized)
 VALUES(d,u,version,'transport',clock_timestamp(),now(),1,'fixture'||i,'1','IRacing','{}',jsonb_build_object(
 'transportSessionId','transport','source',jsonb_build_object('connectorVersion',version),
 'observationPolicyRequested',requested,'session','{"sessionType":"Race","observedSessionId":"sim-sub42-s1"}'::jsonb,
 'identity','{"carId":"c","trackId":1,"trackConfig":"x","currentDriverName":"test","currentDriverId":"d"}'::jsonb));
 row_data:=jsonb_build_object('device_id',d,'summary_uid',md5('lap'||i)::uuid,'summary_id','lap','segment_id','seg',
   'transport_session_id','transport','delivered_session_id','transport','observed_session_id','sim-sub42-s1',
   'lap_number',3,'started_at',t,'ended_at',t+interval '100 seconds','current_driver_name','test',
   'record_revision',1,'aggregation_version',1,'complete',true,'fuel_start_litres',30,'fuel_end_litres',27,
   'coverage',jsonb_build_object('fuel',cov,'temperature',cov,'load',cov));
 IF mode <> 'absent' THEN
   o:=jsonb_build_object('version',2,'capture',jsonb_build_object('deviceId',d),
    'interval',jsonb_build_object('firstSampleAt',to_char(t AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
     'lastSampleAt',to_char((t+interval '100 seconds') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
     'samples',1000,'maxGapSeconds',0.1,'unknownSeconds',0,'edgeBeforeSeconds',0,'edgeAfterSeconds',0.1),
    'context','{"carId":"c","trackId":1,"trackName":"test","trackConfig":"x","sessionNumber":1,"sessionUniqueId":2}'::jsonb,
    'fuelQuality',jsonb_build_object('driverId','d','pitRoad',false,'refuel',false,'driverChanged',false,'resetOrTow',mode='reset'));
   row_data:=row_data||jsonb_build_object('observation',o);
 END IF;
 IF mode='mismatch' THEN
   row_data:=jsonb_set(row_data,'{current_driver_name}','"other"');
   row_data:=jsonb_set(row_data,'{observation,driverNameContinuity}','{"value":"unchanged"}');
 END IF;
 result:=public.simhub_apply_lap_row(row_data);
 ASSERT result='accepted',result;
 IF mode='clean' THEN
   ASSERT public.simhub_apply_lap_row(row_data||'{"record_revision":2}')='superseded';
 END IF;
 IF mode='line' THEN
   -- Exercise the reader independently of whether the optional validator is installed.
   o:=o||'{"lineV1":{"sessionType":"Race","startMs":90000,"endMs":180000,"startGapMs":50,"endGapMs":50,"regime":"free"}}';
   UPDATE public.simhub_lap_summaries l SET observation=o,record_revision=2,
     content_hash=public.simhub_lap_row_hash_v2(jsonb_populate_record(l,jsonb_build_object('observation',o)))
     WHERE device_id=d::text;
 END IF;
END $$;
SELECT pg_temp.seed(1,'0.7.6.11',false,'absent');
SELECT pg_temp.seed(2,'0.7.6.11',true,'clean');
SELECT pg_temp.seed(3,'0.7.6.11',true,'reset');
SELECT pg_temp.seed(4,'0.7.6.11',true,'absent');
SELECT pg_temp.seed(5,'0.7.6.12',false,'absent');
SELECT pg_temp.seed(6,'0.7.6.12',true,'line');
SELECT pg_temp.seed(7,'0.7.6.12',true,'mismatch');
-- A later agreeing frame must not repair a contradiction at delivery.
UPDATE public.simhub_telemetry_latest SET v3_normalized=jsonb_set(v3_normalized,'{identity,currentDriverName}','"other"')
 WHERE owner_user_id=md5('owner7')::uuid;
-- Exercise both the queue and the materialized revision while the actual
-- public row still exists. Change segment/lap so duplicate detection cannot help.
CREATE FUNCTION pg_temp.try_strip() RETURNS void LANGUAGE plpgsql AS $$
DECLARE l public.simhub_lap_summaries; p jsonb;
BEGIN
 SELECT * INTO STRICT l FROM public.simhub_lap_summaries WHERE summary_uid=md5('lap6')::uuid;
 p:=to_jsonb(l)||jsonb_build_object('record_revision',3,'observation',l.observation-'lineV1');
 BEGIN
   PERFORM public.simhub_apply_lap_row(p);
   RAISE EXCEPTION 'line stripped from revision';
 EXCEPTION WHEN check_violation THEN ASSERT SQLERRM='line evidence downgrade'; END;
 BEGIN
   PERFORM public.simhub_apply_lap_row(p||jsonb_build_object('id',gen_random_uuid(),'summary_uid',gen_random_uuid(),
     'summary_id','replacement','segment_id','new','lap_number',4,'supersedes_summary_uid',l.summary_uid));
   RAISE EXCEPTION 'line stripped via supersedes';
 EXCEPTION WHEN check_violation THEN ASSERT SQLERRM='line evidence downgrade'; END;
END $$;
SELECT pg_temp.try_strip();
-- A later frame cannot retroactively make an expected observation optional.
UPDATE public.simhub_telemetry_latest SET v3_normalized=jsonb_set(v3_normalized,'{observationPolicyRequested}','false')
 WHERE owner_user_id=md5('owner4')::uuid;
SET LOCAL SESSION AUTHORIZATION pitwall_learning_worker;
DO $$ DECLARE j jsonb; res jsonb; BEGIN
 FOR j IN SELECT value FROM jsonb_array_elements(pitwall_learning.claim_jobs(20,60)) LOOP
   res:=pitwall_learning.materialize_capture_batch((j->>'job_id')::uuid,(j->>'lease_token')::uuid);
   ASSERT res->>'ok'='true',res::text;
 END LOOP;
END $$;
RESET SESSION AUTHORIZATION;
SELECT pg_temp.try_strip();
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM pitwall_learning.source_revisions)=9;
 ASSERT NOT EXISTS (SELECT FROM pitwall_learning.source_revisions WHERE payload ? 'current_driver_name'
   OR payload::text LIKE '%"other"%');
 ASSERT NOT EXISTS (SELECT FROM pitwall_learning.source_revisions WHERE owner_user_id=md5('owner7')::uuid
   AND payload ? 'fuel_delivery');
END $$;
-- Ensure a rejected source cannot rely on absence of a visibility row as its only fence.
INSERT INTO pitwall_learning.fuel_visibility(source_revision_id,owner_user_id,policy_version)
 SELECT id,owner_user_id,account_policy_version FROM pitwall_learning.source_revisions;
SET LOCAL SESSION AUTHORIZATION pitwall_learning_worker;
DO $$ DECLARE j jsonb; k uuid; lease uuid; s jsonb; f jsonb; q jsonb; n integer:=0; BEGIN
 FOR j IN SELECT value FROM jsonb_array_elements(pitwall_learning.claim_jobs(20,60)) LOOP
   k:=(j->>'job_id')::uuid; lease:=(j->>'lease_token')::uuid;
   s:=pitwall_learning.fuel_worker_source(k,lease); f:=pitwall_learning.fuel_worker_server_source(k,lease);
   IF s IS NULL THEN ASSERT f IS NULL; CONTINUE; END IF;
   n:=n+1;
   ASSERT s->>'owner' IN (md5('owner1')::uuid::text,md5('owner2')::uuid::text), 'unsafe source';
   ASSERT s->>'sessionType'='Race';
   ASSERT (f IS NOT NULL)=(s->>'route'='legacy11');
   q:=jsonb_build_object('revision',s->'id','owner',s->'owner','device',s->'device','knownAt',s->'knownAt',
     'policyVersion',1,'sessionType','Race','lap',3,'usedLitres',3,
     'startedAt',extract(epoch from (s#>>'{payload,started_at}')::timestamptz)*1000,
     'endedAt',extract(epoch from (s#>>'{payload,ended_at}')::timestamptz)*1000,
     'session',case when f is null then '[2,1]' else '["transport:sim-sub42-s1"]' end,
     'scope',jsonb_build_object('driver',coalesce(f->>'driver','d'),'car','c','track',1,'layout','x'),
     'context',jsonb_build_array(s->'owner',s->'device',coalesce(f->>'driver','d'),'c',1,'x')::text);
   ASSERT NOT pitwall_learning.fuel_worker_record(k,lease,q-'sessionType');
   ASSERT NOT pitwall_learning.fuel_worker_record_server(k,lease,q-'sessionType');
   ASSERT pitwall_learning.fuel_worker_record(k,lease,q)=(f IS NULL);
   ASSERT pitwall_learning.fuel_worker_record_server(k,lease,q)=(f IS NOT NULL);
 END LOOP;
 ASSERT n=2,'expected legacy11 and clean v2';
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN ASSERT (SELECT count(*) FROM pitwall_learning.fuel_visibility WHERE qualified_data IS NOT NULL)=2; END $$;

-- Change authority after the initial read. Reuse the previously accepted
-- exact result so a refusal cannot be attributed to an invalid test payload.
CREATE FUNCTION pg_temp.refuse_all(only_v2 boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $$
DECLARE j record; n int:=0;
BEGIN
 FOR j IN SELECT jobs.id k,lease_token lease,qualified_data q FROM pitwall_learning.jobs jobs
 JOIN pitwall_learning.fuel_visibility v USING(source_revision_id) WHERE qualified_data IS NOT NULL
 AND (NOT only_v2 OR v.owner_user_id=md5('owner2')::uuid) LOOP
   n:=n+1;
   ASSERT pitwall_learning.fuel_worker_source(j.k,j.lease) IS NULL;
   ASSERT pitwall_learning.fuel_worker_server_source(j.k,j.lease) IS NULL;
   ASSERT NOT pitwall_learning.fuel_worker_record(j.k,j.lease,j.q);
   ASSERT NOT pitwall_learning.fuel_worker_record_server(j.k,j.lease,j.q);
 END LOOP;
 ASSERT n=(CASE WHEN only_v2 THEN 1 ELSE 2 END);
END $$;
SET LOCAL SESSION AUTHORIZATION supabase_admin;
SAVEPOINT clean;
-- Model pre-guard data: a clean, otherwise eligible revision 2 already
-- exists. Neither predecessor is visible in the mutable public row.
INSERT INTO pitwall_learning.capture_batches(source_kind,owner_user_id,account_policy_version,item_count,payload)
 SELECT source_kind,owner_user_id,account_policy_version,1,
   jsonb_set(payload,'{0,payload,observation,lineV1}','{"sessionType":"Practice"}')
 FROM pitwall_learning.capture_batches WHERE owner_user_id=md5('owner2')::uuid AND payload#>>'{0,record_revision}'='1';
SELECT pg_temp.refuse_all(true);
ROLLBACK TO clean;
INSERT INTO pitwall_learning.source_revisions(source_kind,device_id,source_uid,record_revision,content_hash,
 source_received_at,owner_user_id,owner_basis,account_policy_version,payload,quality_reasons)
 SELECT source_kind,device_id,source_uid,1,repeat('c',32),source_received_at,owner_user_id,owner_basis,
   account_policy_version,jsonb_set(payload,'{observation,lineV1}','{"sessionType":"Practice"}'),quality_reasons
 FROM pitwall_learning.source_revisions WHERE owner_user_id=md5('owner2')::uuid AND record_revision=1;
SELECT pg_temp.refuse_all(true);
ROLLBACK TO clean;
UPDATE public.simhub_telemetry_latest SET v3_normalized=jsonb_set(v3_normalized,'{identity,currentDriverName}','"other"');
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
UPDATE pitwall_learning.account_policy SET policy_version=2;
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
UPDATE pitwall_learning.account_policy SET personal_fit_enabled=false;
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
UPDATE public.simhub_devices SET revoked_at=now(),device_status='revoked';
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
UPDATE public.simhub_telemetry_latest SET v3_normalized=jsonb_set(v3_normalized,'{session,sessionType}','"Practice"');
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
UPDATE public.simhub_telemetry_latest SET session_id='other';
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
UPDATE public.simhub_lap_summaries SET record_revision=record_revision+1;
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
UPDATE public.simhub_lap_summaries SET content_hash=repeat('a',32);
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
INSERT INTO pitwall_learning.source_revisions(source_kind,device_id,source_uid,record_revision,content_hash,
 source_received_at,owner_user_id,owner_basis,account_policy_version,payload,quality_reasons)
 SELECT source_kind,device_id,source_uid,record_revision,repeat('b',32),source_received_at,
 owner_user_id,owner_basis,account_policy_version,payload,quality_reasons FROM pitwall_learning.source_revisions;
SELECT pg_temp.refuse_all();
ROLLBACK TO clean;
INSERT INTO pitwall_learning.source_revisions(source_kind,device_id,source_uid,record_revision,content_hash,
 source_received_at,owner_user_id,owner_basis,account_policy_version,payload,quality_reasons)
 SELECT source_kind,device_id,source_uid,record_revision+10,content_hash,source_received_at,
 owner_user_id,owner_basis,account_policy_version,payload,quality_reasons FROM pitwall_learning.source_revisions;
SELECT pg_temp.refuse_all();
ROLLBACK;
