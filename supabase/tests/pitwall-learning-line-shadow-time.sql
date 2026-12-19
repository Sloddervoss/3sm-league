-- psql -X -v ON_ERROR_STOP=1 after 190500 + pitwall-learning-line-shadow.sql
-- in a fresh private line_test.sh fixture. Separate commits exercise pending jobs.
SET plpgsql.check_asserts=on;
DO $$ BEGIN
 IF current_database() NOT LIKE 'lineshadow%' OR inet_server_addr() IS NOT NULL THEN RAISE EXCEPTION 'fixture required'; END IF;
 ASSERT NOT has_table_privilege('pitwall_learning_worker','pitwall_learning.line_cutoff','SELECT');
 ASSERT NOT has_function_privilege('service_role','pitwall_learning.line_adjacent(jsonb,jsonb)','execute');
END $$;
SELECT public.fixture_line(3,1,1,now()-interval '1 second');
SET SESSION AUTHORIZATION pitwall_learning_worker;
SELECT pitwall_learning.claim_jobs(1,60)->0 AS j \gset
SELECT pitwall_learning.materialize_capture_batch((:'j'::jsonb->>'job_id')::uuid,(:'j'::jsonb->>'lease_token')::uuid);
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
 ASSERT EXISTS(SELECT FROM pitwall_learning.jobs WHERE status='pending' AND kind='source_validate');
 ASSERT EXISTS(SELECT FROM pitwall_learning.line_current WHERE owner_id=md5('line-owner3')::uuid
   AND (base->>'startedAt')::bigint=floor(extract(epoch FROM started)*1000)-250
   AND (base->>'endedAt')::bigint=floor(extract(epoch FROM ended)*1000)-250);
END $$;
UPDATE pitwall_learning.account_policy SET personal_fit_enabled=false WHERE owner_user_id=md5('line-owner3')::uuid;
SELECT since_at AS cutoff FROM pitwall_learning.line_cutoff WHERE owner_id=md5('line-owner3')::uuid \gset
UPDATE pitwall_learning.account_policy SET personal_fit_enabled=true WHERE owner_user_id=md5('line-owner3')::uuid;
SELECT 1/(since_at>=:'cutoff'::timestamptz)::int FROM pitwall_learning.line_cutoff WHERE owner_id=md5('line-owner3')::uuid;
SET SESSION AUTHORIZATION pitwall_learning_worker;
SELECT pitwall_learning.claim_jobs(1,60)->0 AS j \gset
SELECT 1/(pitwall_learning.line_source((:'j'::jsonb->>'job_id')::uuid,(:'j'::jsonb->>'lease_token')::uuid)='{"blocked":true}'::jsonb)::int;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
 ASSERT NOT EXISTS(SELECT FROM pitwall_learning.line_current WHERE owner_id=md5('line-owner3')::uuid);
 ASSERT NOT EXISTS(SELECT FROM pitwall_learning.line_shadow WHERE owner_id=md5('line-owner3')::uuid);
END $$;

DO $$
DECLARE h pitwall_learning.line_shadow; m pitwall_learning.line_shadow; t pitwall_learning.line_shadow;
BEGIN
 h.fact:='{"segment":"s","endMl":50000,"endMs":8000,"endedUs":8250000,"endedAt":8000,"endGapMs":50}';
 m.fact:='{"segment":"s","startMl":50000,"startMs":8000,"startedUs":8250000,"startedAt":8000,"startGapMs":50,
          "endMl":47000,"endMs":10000,"endedUs":10250000,"endedAt":10000,"endGapMs":1,"knownAt":10300}';
 t.fact:='{"segment":"s","startMl":47000,"startMs":10000,"startedUs":10250000,"startedAt":10000,"startGapMs":1}';
 h.sealed_at:=to_timestamp(9); h.confirmed_at:=to_timestamp(9.998);
 ASSERT pitwall_learning.line_timely(h,m,t);
 h.confirmed_at:=h.confirmed_at+interval '1 microsecond';
 ASSERT NOT pitwall_learning.line_timely(h,m,t);
 h.confirmed_at:=to_timestamp(9.2);
 t.fact:=t.fact||'{"startGapMs":50}'; ASSERT NOT pitwall_learning.line_timely(h,m,t);
 t.fact:=t.fact||'{"startGapMs":1,"startedUs":10250001}'; ASSERT NOT pitwall_learning.line_timely(h,m,t);
 t.fact:=t.fact||'{"startedUs":10250000}';
 m.fact:=m.fact||'{"endedAt":9100,"endedUs":9350000}'; ASSERT NOT pitwall_learning.line_timely(h,m,t);
END $$;
