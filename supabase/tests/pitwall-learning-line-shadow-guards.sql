-- Run inside the disposable line_test.sh fixture. Roll back each mutation.
BEGIN;
SET LOCAL plpgsql.check_asserts=on;
DO $$ BEGIN
 IF current_database() NOT LIKE 'lineshadow%' OR inet_server_addr() IS NOT NULL THEN RAISE EXCEPTION 'fixture required'; END IF;
 ASSERT NOT EXISTS (SELECT FROM pitwall_learning.fuel_visibility WHERE owner_user_id IN
  (md5('line-owner1')::uuid,md5('line-owner2')::uuid,md5('line-owner3')::uuid));
 ASSERT NOT EXISTS (SELECT FROM pitwall_learning.models WHERE owner_user_id=md5('line-owner1')::uuid);
 ASSERT NOT EXISTS (SELECT FROM pitwall_learning.line_shadow WHERE frozen ? 'features' AND
  (frozen#>>'{features,forecast,knownAt}')::bigint IS DISTINCT FROM ceil(extract(epoch FROM sealed_at)*1000));
 ASSERT NOT EXISTS (SELECT FROM pitwall_learning.line_shadow t JOIN pitwall_learning.line_shadow p
  ON p.revision=(t.attempt->>'id')::uuid WHERE t.attempt->>'status'='paired' AND
    (p.confirmed_at IS NULL OR p.confirmed_at<p.sealed_at OR p.session_key<>t.session_key OR p.lap+2<>t.lap
     OR p.frozen->'prediction' IS DISTINCT FROM t.attempt->'prediction'
     OR ceil(extract(epoch FROM p.confirmed_at)*1000)+1>=(t.fact->>'startedAt')::bigint));
END $$;
SAVEPOINT retention;
UPDATE pitwall_learning.account_policy SET retention_forecast_days=1 WHERE owner_user_id=md5('line-owner1')::uuid;
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM pitwall_learning.line_shadow WHERE owner_id=md5('line-owner1')::uuid); END $$;
ROLLBACK TO retention;
SAVEPOINT conflict;
UPDATE public.simhub_lap_summaries SET record_revision=record_revision+1
 WHERE device_id='00000000-0000-4000-8000-000000000001' AND observed_session_id='sim-uid1-s1' AND lap_number=2;
SET LOCAL SESSION AUTHORIZATION pitwall_learning_worker;
SELECT pitwall_learning.line_maintain();
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
 ASSERT NOT EXISTS(SELECT FROM pitwall_learning.line_shadow WHERE owner_id=md5('line-owner1')::uuid
   AND observed='sim-uid1-s1' AND (lap=2 OR (lap=3 AND frozen IS NOT NULL)));
 ASSERT EXISTS(SELECT FROM pitwall_learning.line_shadow WHERE owner_id=md5('line-owner2')::uuid AND lap=3 AND pace ? 'seconds');
END $$;
ROLLBACK TO conflict;
SELECT public.fixture_line(4,1,1,date_trunc('milliseconds',now()));
SET LOCAL SESSION AUTHORIZATION pitwall_learning_worker;
SELECT pitwall_learning.claim_jobs(1,60)->0 AS j \gset
SELECT pitwall_learning.materialize_capture_batch((:'j'::jsonb->>'job_id')::uuid,(:'j'::jsonb->>'lease_token')::uuid);
SELECT pitwall_learning.claim_jobs(1,60)->0 AS j \gset
SELECT pitwall_learning.line_source((:'j'::jsonb->>'job_id')::uuid,(:'j'::jsonb->>'lease_token')::uuid)->>'token' AS pin \gset
RESET SESSION AUTHORIZATION;
UPDATE pitwall_learning.account_policy SET personal_fit_enabled=false WHERE owner_user_id=md5('line-owner4')::uuid;
SET LOCAL SESSION AUTHORIZATION pitwall_learning_worker;
SELECT 1/(NOT pitwall_learning.line_store((:'j'::jsonb->>'job_id')::uuid,(:'j'::jsonb->>'lease_token')::uuid,:'pin','{}'))::integer;
SELECT 1/(pitwall_learning.line_source((:'j'::jsonb->>'job_id')::uuid,(:'j'::jsonb->>'lease_token')::uuid)='{"blocked":true}'::jsonb)::integer;
RESET SESSION AUTHORIZATION;
ROLLBACK;
