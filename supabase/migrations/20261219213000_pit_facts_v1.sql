-- After pit_visit_v1 and before enabling the separate facts route. No new reader.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL search_path=pg_catalog,pg_temp;
ALTER TABLE pitwall_learning.pit_loss_v2
  ADD COLUMN IF NOT EXISTS stop_v1 jsonb,
  ADD COLUMN IF NOT EXISTS gate_v1 jsonb;
ALTER TABLE pitwall_learning.pit_loss_v2 DROP CONSTRAINT IF EXISTS pit_facts_parent;
ALTER TABLE pitwall_learning.pit_loss_v2 ADD CONSTRAINT pit_facts_parent
  CHECK (visit_uid IS NOT NULL OR (stop_v1 IS NULL AND gate_v1 IS NULL));

-- Never rotate the shared F2/fuel/line policy clock. Remove the earlier draft
-- trigger on reapply. Watermarks survive safe disable and empty fact slots.
DROP TRIGGER IF EXISTS pit_fact_epoch_v1 ON pitwall_learning.account_policy;
DROP FUNCTION IF EXISTS pitwall_learning.pit_fact_epoch_v1();
CREATE TABLE IF NOT EXISTS pitwall_learning.pit_fact_cutoff_v1 (
  owner_id uuid UNIQUE REFERENCES pitwall_learning.account_policy(owner_user_id) ON DELETE CASCADE,
  device_id uuid UNIQUE REFERENCES public.simhub_devices(id) ON DELETE CASCADE,
  runtime boolean UNIQUE CHECK (runtime),
  since_at timestamptz NOT NULL,
  CHECK (num_nonnulls(owner_id,device_id,runtime)=1)
);
ALTER TABLE pitwall_learning.pit_fact_cutoff_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pitwall_learning.pit_fact_cutoff_v1 FROM PUBLIC,anon,authenticated,service_role;
DO $$
DECLARE grantee_role regrole;
BEGIN
  FOR grantee_role IN SELECT DISTINCT a.grantee::regrole FROM pg_class c,LATERAL aclexplode(c.relacl) a
    WHERE c.oid='pitwall_learning.pit_fact_cutoff_v1'::regclass AND a.grantee<>c.relowner LOOP
    EXECUTE format('REVOKE ALL ON pitwall_learning.pit_fact_cutoff_v1 FROM %s',grantee_role);
  END LOOP;
END $$;

-- Lock order follows the grant. Device re-pair/renewal after expiry and global
-- stop/start also invalidate pending receipts. Parent bodies remain immutable;
-- account and device deletes already cascade through the parent foreign keys.
CREATE OR REPLACE FUNCTION pitwall_learning.pit_fact_withdraw_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_RELID='pitwall_learning.account_policy'::regclass THEN
    INSERT INTO pitwall_learning.pit_fact_cutoff_v1 AS c(owner_id,since_at) VALUES(NEW.owner_user_id,clock_timestamp())
      ON CONFLICT(owner_id) DO UPDATE SET since_at=greatest(c.since_at,excluded.since_at);
    UPDATE pitwall_learning.pit_loss_v2 SET stop_v1=NULL,gate_v1=NULL
      WHERE owner_user_id=NEW.owner_user_id AND (stop_v1 IS NOT NULL OR gate_v1 IS NOT NULL);
  ELSIF TG_RELID='public.simhub_devices'::regclass THEN
    INSERT INTO pitwall_learning.pit_fact_cutoff_v1 AS c(device_id,since_at) VALUES(NEW.id,clock_timestamp())
      ON CONFLICT(device_id) DO UPDATE SET since_at=greatest(c.since_at,excluded.since_at);
    UPDATE pitwall_learning.pit_loss_v2 SET stop_v1=NULL,gate_v1=NULL
      WHERE device_id=NEW.id AND visit_uid IS NOT NULL AND (stop_v1 IS NOT NULL OR gate_v1 IS NOT NULL);
  ELSE
    INSERT INTO pitwall_learning.pit_fact_cutoff_v1 AS c(runtime,since_at) VALUES(true,clock_timestamp())
      ON CONFLICT(runtime) DO UPDATE SET since_at=greatest(c.since_at,excluded.since_at);
    UPDATE pitwall_learning.pit_loss_v2 SET stop_v1=NULL,gate_v1=NULL WHERE stop_v1 IS NOT NULL OR gate_v1 IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER pit_fact_policy_v1 AFTER UPDATE ON pitwall_learning.account_policy
  FOR EACH ROW WHEN (OLD.updated_at IS DISTINCT FROM NEW.updated_at OR OLD.policy_version<>NEW.policy_version
    OR OLD.capture_enabled<>NEW.capture_enabled OR OLD.personal_fit_enabled<>NEW.personal_fit_enabled
    OR OLD.serving_enabled<>NEW.serving_enabled OR NEW.retention_source_days<OLD.retention_source_days)
  EXECUTE FUNCTION pitwall_learning.pit_fact_withdraw_v1();
-- Also cover delete/recreate with the same identifiers and policy timestamp.
CREATE OR REPLACE TRIGGER pit_fact_policy_start_v1 AFTER INSERT ON pitwall_learning.account_policy
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.pit_fact_withdraw_v1();
CREATE OR REPLACE TRIGGER pit_fact_device_start_v1 AFTER INSERT ON public.simhub_devices
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.pit_fact_withdraw_v1();
CREATE OR REPLACE TRIGGER pit_fact_device_v1 AFTER UPDATE OF owner_user_id,paired_at,revoked_at,expires_at,token_hash
  ON public.simhub_devices FOR EACH ROW WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id
    OR OLD.paired_at IS DISTINCT FROM NEW.paired_at OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at
    OR OLD.token_hash IS DISTINCT FROM NEW.token_hash OR (OLD.expires_at IS DISTINCT FROM NEW.expires_at
      AND (OLD.expires_at<=clock_timestamp() OR NEW.expires_at<=clock_timestamp())))
  EXECUTE FUNCTION pitwall_learning.pit_fact_withdraw_v1();
CREATE OR REPLACE TRIGGER pit_fact_runtime_v1 AFTER UPDATE ON pitwall_learning.runtime_settings
  FOR EACH ROW WHEN (OLD.capture_enabled<>NEW.capture_enabled OR OLD.observation_enabled<>NEW.observation_enabled)
  EXECUTE FUNCTION pitwall_learning.pit_fact_withdraw_v1();
CREATE OR REPLACE TRIGGER pit_fact_runtime_start_v1 AFTER INSERT OR DELETE ON pitwall_learning.runtime_settings
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.pit_fact_withdraw_v1();
CREATE OR REPLACE TRIGGER pit_fact_runtime_reset_v1 AFTER TRUNCATE ON pitwall_learning.runtime_settings
  FOR EACH STATEMENT EXECUTE FUNCTION pitwall_learning.pit_fact_withdraw_v1();

-- Existing periodic worker, including idle cohorts. Keep its signature, output,
-- grants and session guard. No independent cron, no new worker permissions.
CREATE OR REPLACE FUNCTION pitwall_learning.prune_pit_facts_v1(n integer) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
  WITH expired AS (
    SELECT v.id FROM pitwall_learning.pit_loss_v2 v
    WHERE (v.stop_v1 IS NOT NULL OR v.gate_v1 IS NOT NULL) AND NOT EXISTS (
      SELECT FROM pitwall_learning.pit_visit_grants g WHERE g.owner_user_id=v.owner_user_id
        AND g.device_id=v.device_id AND g.policy_version=v.policy_version AND g.updated_at=v.visit_epoch
        AND (v.visit_body#>>'{entry,capturedAt}')::timestamptz>=statement_timestamp()-make_interval(days=>g.retention_source_days)
    ) ORDER BY v.id LIMIT n FOR UPDATE OF v SKIP LOCKED
  ) UPDATE pitwall_learning.pit_loss_v2 SET stop_v1=NULL,gate_v1=NULL WHERE id IN (SELECT id FROM expired);
$$;
DO $$
DECLARE body text := pg_get_functiondef('pitwall_learning.fuel_worker_retention(integer)'::regprocedure);
  hook text := 'PERFORM pitwall_learning.prune_pit_facts_v1(p_limit);';
BEGIN
  IF position(hook in body)=0 THEN
    IF cardinality(string_to_array(body,'RETURN result;'))<>2 OR position('p_limit NOT BETWEEN 1 AND 1000' in body)=0
      OR position('Not a learning worker' in body)=0 THEN RAISE EXCEPTION 'Unexpected worker retention'; END IF;
    EXECUTE replace(body,'RETURN result;',hook || E'\n RETURN result;');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION pitwall_learning.pit_fact_stamp_v1(s text) RETURNS timestamptz
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF (s COLLATE "C" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$'
    AND to_char(s::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')=s) IS NOT TRUE
  THEN RAISE data_exception; END IF;
  RETURN s::timestamptz;
END $$;
CREATE OR REPLACE FUNCTION pitwall_learning.pit_fact_number_v1(j jsonb,maximum numeric,places integer) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF jsonb_typeof(j) IS DISTINCT FROM 'number' THEN RAISE data_exception; END IF;
  IF j::numeric NOT BETWEEN 0 AND maximum OR j::numeric<>round(j::numeric,places) THEN RAISE data_exception; END IF;
  RETURN j::numeric;
END $$;

-- Validate independently of arrival order. Return the three parent-dependent
-- measurements (standing sum, A and B in sim seconds); NULL = malformed.
CREATE OR REPLACE FUNCTION pitwall_learning.pit_fact_measure_v1(f jsonb) RETURNS numeric[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  fields text[] := ARRAY['visitUid','revision','kind','connectorVersion','policyVersion','policyUpdatedAt',
    'transportSessionId','observedSessionId','segmentId','entryAt','exitAt','facts'];
  data jsonb := f->'facts'; observed text := f->>'observedSessionId';
  epoch timestamptz; entered timestamptz; ended timestamptz;
  k text; point text; sample jsonb; i integer; refs numeric; duration numeric; standing numeric:=0;
  pct numeric; distance numeric; offset_pct numeric; t numeric[]; p numeric[]; utc timestamptz[];
  crossing numeric; crossings numeric[]:=ARRAY[NULL::numeric];
BEGIN
  IF jsonb_typeof(f) IS DISTINCT FROM 'object' OR jsonb_typeof(data) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  IF (f ?& fields AND f-fields='{}'::jsonb AND f->'revision'='1'::jsonb AND f->'policyVersion' IN ('1'::jsonb,'2'::jsonb)
    AND f->>'kind' IN ('stop','gate') AND (f->>'visitUid') COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND (f->>'transportSessionId') COLLATE "C" ~ '^simhub-[0-9a-f]{32}$'
    AND observed COLLATE "C" ~ '^sim-(sub|event|uid)[1-9][0-9]{0,9}-s(0|[1-9][0-9]{0,3})$'
    AND substring(observed from '([0-9]+)-s')::bigint<=2147483647 AND substring(observed from '-s([0-9]+)$')::integer<=1000
    AND (f->>'segmentId') COLLATE "C" ~ '^seg-[0-9a-f]{12}$'
    AND (f->>'connectorVersion') COLLATE "C" ~ '^[0-9]{1,5}([.][0-9]{1,5}){3}$') IS NOT TRUE THEN RETURN NULL; END IF;
  epoch:=pitwall_learning.pit_fact_stamp_v1(f->>'policyUpdatedAt');
  entered:=pitwall_learning.pit_fact_stamp_v1(f->>'entryAt');
  ended:=pitwall_learning.pit_fact_stamp_v1(f->>'exitAt');
  IF epoch>entered OR entered>=ended OR ended>statement_timestamp()+interval '60 seconds' THEN RETURN NULL; END IF;
  IF f->>'kind'='stop' THEN
    fields:=ARRAY['waitingSeconds','stallStandingSeconds','unknownStandingSeconds','fuelBeforeLitres','fuelAfterLitres'];
    IF NOT (data ?& fields AND data-fields='{}'::jsonb) THEN RETURN NULL; END IF;
    FOREACH k IN ARRAY fields LOOP
      IF k LIKE 'fuel%' THEN
        IF data->k<>'null'::jsonb THEN PERFORM pitwall_learning.pit_fact_number_v1(data->k,250,3); END IF;
      ELSE standing:=standing+pitwall_learning.pit_fact_number_v1(data->k,320,3); END IF;
    END LOOP;
    RETURN ARRAY[standing,NULL,NULL];
  END IF;
  fields:=ARRAY['gateVersion','direction','quality','aPct','bPct','a','b','pitSegmentSeconds','normalSegmentSeconds','referenceCount'];
  IF (data ?& fields AND data-fields='{}'::jsonb AND data->>'gateVersion'='trace-grid-1' AND data->>'direction'='forward'
    AND data->>'quality'='provisional' AND data->'aPct'<>data->'bPct') IS NOT TRUE THEN RETURN NULL; END IF;
  refs:=pitwall_learning.pit_fact_number_v1(data->'referenceCount',12,0);
  duration:=pitwall_learning.pit_fact_number_v1(data->'pitSegmentSeconds',600,3);
  IF duration=0 THEN RETURN NULL; END IF;
  IF refs<3 THEN
    IF data->'normalSegmentSeconds'<>'null'::jsonb THEN RETURN NULL; END IF;
  ELSIF pitwall_learning.pit_fact_number_v1(data->'normalSegmentSeconds',600,3)=0 THEN RETURN NULL; END IF;
  FOREACH k IN ARRAY ARRAY['a','b'] LOOP
    pct:=pitwall_learning.pit_fact_number_v1(data->(k||'Pct'),.995,3);
    IF mod(pct,.005)<>0 OR jsonb_typeof(data->k)<>'object' THEN RETURN NULL; END IF;
    IF (data->k)-ARRAY['lo','hi']<>'{}'::jsonb THEN RETURN NULL; END IF;
    i:=0;
    FOREACH point IN ARRAY ARRAY['lo','hi'] LOOP
      i:=i+1; sample:=data->k->point;
      IF jsonb_typeof(sample) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
      IF sample-ARRAY['capturedAt','sessionTimeSeconds','lapDistancePct']<>'{}'::jsonb THEN RETURN NULL; END IF;
      t[i]:=pitwall_learning.pit_fact_number_v1(sample->'sessionTimeSeconds',2147483,9);
      p[i]:=pitwall_learning.pit_fact_number_v1(sample->'lapDistancePct',.999999999,9);
      utc[i]:=pitwall_learning.pit_fact_stamp_v1(sample->>'capturedAt');
    END LOOP;
    distance:=mod(1+p[2]-p[1],1); offset_pct:=mod(1+pct-p[1],1);
    IF distance=0 OR distance>.02 OR offset_pct=0 OR offset_pct>distance OR t[2]<=t[1] OR t[2]-t[1]>.25
      OR utc[1]<epoch OR utc[2]<=utc[1] OR utc[2]-utc[1]>interval '1 second'
      OR utc[2]>statement_timestamp()+interval '60 seconds' THEN RETURN NULL; END IF;
    -- Compare interpolated UTC without rounding the crossing to a microsecond.
    IF (k='a' AND extract(epoch FROM entered-utc[1])*distance<=extract(epoch FROM utc[2]-utc[1])*offset_pct)
      OR (k='b' AND extract(epoch FROM ended-utc[1])*distance>=extract(epoch FROM utc[2]-utc[1])*offset_pct)
    THEN RETURN NULL; END IF;
    crossing:=t[1]+(t[2]-t[1])*offset_pct/distance;
    crossings:=array_append(crossings,crossing);
  END LOOP;
  IF abs(crossings[3]-crossings[2]-duration)>.003 THEN RETURN NULL; END IF;
  RETURN crossings;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.simhub_store_pit_fact_v1(p_token_hash text,p_fact jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='100ms' AS $$
DECLARE
  d public.simhub_devices%ROWTYPE; g pitwall_learning.pit_visit_grants%ROWTYPE;
  saved pitwall_learning.pit_loss_v2%ROWTYPE; actual pitwall_learning.pit_loss_v2%ROWTYPE;
  uid uuid; kind text:=p_fact->>'kind'; measured numeric[]; minimum_version text; entered timestamptz;
  slot jsonb; result text:='duplicate'; cutoff timestamptz;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;
  SELECT * INTO d FROM public.simhub_devices WHERE token_hash=p_token_hash
    AND p_token_hash COLLATE "C" ~ '^[0-9a-f]{64}$' FOR SHARE;
  IF NOT FOUND OR d.revoked_at IS NOT NULL OR d.expires_at<=clock_timestamp() THEN RETURN '{"error":"invalid_device"}'; END IF;
  SELECT * INTO g FROM pitwall_learning.pit_visit_grants WHERE device_id=d.id AND owner_user_id=d.owner_user_id FOR SHARE;
  IF d.expires_at<=clock_timestamp() THEN RETURN '{"error":"invalid_device"}'; END IF;
  IF NOT FOUND OR g.policy_version NOT IN (1,2) THEN RETURN '{"error":"policy_denied"}'; END IF;
  measured:=pitwall_learning.pit_fact_measure_v1(p_fact);
  IF measured IS NULL THEN RETURN '{"error":"invalid_payload"}'; END IF;
  IF g.policy_version IS DISTINCT FROM (p_fact->'policyVersion')::integer
    OR g.updated_at IS DISTINCT FROM (p_fact->>'policyUpdatedAt')::timestamptz OR g.updated_at>clock_timestamp()
  THEN RETURN '{"error":"policy_denied"}'; END IF;
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN RETURN '{"error":"unavailable"}'; END IF;
  LOCK TABLE simhub_updates.policy,simhub_updates.holds IN SHARE MODE NOWAIT;
  SELECT minimum INTO minimum_version FROM public.simhub_ingest_devices WHERE id=d.id;
  IF NOT FOUND THEN RETURN '{"error":"unavailable"}'; END IF;
  IF simhub_updates.parts(p_fact->>'connectorVersion')<simhub_updates.parts(minimum_version)
  THEN RETURN '{"error":"connector_update_required"}'; END IF;
  entered:=(p_fact->>'entryAt')::timestamptz;
  -- Read after locking all grant sources. A gate starts at its first sample,
  -- not entry. Reject a late parent too, even when policyUpdatedAt was reused.
  SELECT max(since_at) INTO cutoff FROM pitwall_learning.pit_fact_cutoff_v1
    WHERE owner_id=d.owner_user_id OR device_id=d.id OR runtime=true;
  IF entered<=cutoff OR (p_fact#>>'{facts,a,lo,capturedAt}')::timestamptz<=cutoff
  THEN RETURN '{"error":"policy_denied"}'; END IF;
  IF entered<clock_timestamp()-make_interval(days=>g.retention_source_days) THEN RETURN '{"error":"visit_out_of_window"}'; END IF;
  IF NOT pg_try_advisory_xact_lock(143500,hashtext(d.owner_user_id::text)) THEN RETURN '{"error":"unavailable"}'; END IF;
  uid:=(p_fact->>'visitUid')::uuid;
  SELECT * INTO saved FROM pitwall_learning.pit_loss_v2 WHERE device_id=d.id AND visit_uid=uid FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (SELECT FROM pitwall_learning.retired_pit_visit_v1 WHERE device_id=d.id AND visit_uid=uid)
    THEN RETURN '{"error":"visit_out_of_window"}'; END IF;
    RETURN '{"error":"parent_pending"}';
  END IF;
  -- An already accepted parent can be clock-skewed into the future.
  IF saved.received_at<=cutoff THEN RETURN '{"error":"policy_denied"}'; END IF;
  IF saved.owner_user_id IS DISTINCT FROM d.owner_user_id OR saved.visit_epoch IS DISTINCT FROM g.updated_at
    OR saved.policy_version IS DISTINCT FROM g.policy_version OR saved.visit_exit_at IS DISTINCT FROM (p_fact->>'exitAt')::timestamptz
    OR saved.visit_body#>'{entry,capturedAt}' IS DISTINCT FROM p_fact->'entryAt'
    OR saved.visit_body#>'{exit,capturedAt}' IS DISTINCT FROM p_fact->'exitAt'
    OR (saved.visit_body @> (p_fact-ARRAY['entryAt','exitAt','kind','facts'])) IS NOT TRUE
  THEN RETURN '{"error":"fact_conflict"}'; END IF;
  IF kind='stop' THEN
    IF (abs(measured[1]-saved.standing_seconds)<=.002) IS NOT TRUE THEN RETURN '{"error":"invalid_payload"}'; END IF;
    slot:=saved.stop_v1;
  ELSE
    IF (measured[2]<(saved.visit_body#>'{entry,sessionTimeSeconds}')::numeric
      AND measured[3]>(saved.visit_body#>'{exit,sessionTimeSeconds}')::numeric) IS NOT TRUE THEN RETURN '{"error":"invalid_payload"}'; END IF;
    slot:=saved.gate_v1;
  END IF;
  IF slot IS NULL THEN
    IF kind='stop' THEN
      UPDATE pitwall_learning.pit_loss_v2 SET stop_v1=p_fact WHERE id=saved.id AND stop_v1 IS NULL;
      saved.stop_v1:=p_fact;
    ELSE
      UPDATE pitwall_learning.pit_loss_v2 SET gate_v1=p_fact WHERE id=saved.id AND gate_v1 IS NULL;
      saved.gate_v1:=p_fact;
    END IF;
    result:='inserted';
  ELSIF slot<>p_fact THEN RETURN '{"error":"fact_conflict"}'; END IF;
  SELECT * INTO STRICT actual FROM pitwall_learning.pit_loss_v2 WHERE device_id=d.id AND visit_uid=uid FOR UPDATE;
  IF actual IS DISTINCT FROM saved OR d.expires_at<=clock_timestamp()
    OR entered<clock_timestamp()-make_interval(days=>g.retention_source_days)
  THEN RAISE EXCEPTION 'Pit fact readback failed'; END IF;
  RETURN jsonb_build_object('stored',true,'visitUid',uid,'revision',1,'kind',kind,'result',result);
EXCEPTION WHEN lock_not_available THEN RETURN '{"error":"unavailable"}';
END $$;
COMMENT ON FUNCTION public.simhub_store_pit_fact_v1(text,jsonb) IS
  'Service only. After commit: {stored:true,visitUid,revision:1,kind:stop|gate,result:inserted|duplicate}. Otherwise {error:code} (F2 plus parent_pending 503, fact_conflict 409) or exception; never ACK.';

-- Include explicit and inherited installation-specific defaults.
DO $$
DECLARE fn regprocedure; grantee_role regrole;
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.simhub_store_pit_fact_v1(text,jsonb)'::regprocedure,
    'pitwall_learning.pit_fact_measure_v1(jsonb)'::regprocedure,'pitwall_learning.pit_fact_stamp_v1(text)'::regprocedure,
    'pitwall_learning.pit_fact_number_v1(jsonb,numeric,integer)'::regprocedure,
    'pitwall_learning.pit_fact_withdraw_v1()'::regprocedure,'pitwall_learning.prune_pit_facts_v1(integer)'::regprocedure] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',fn);
    FOR grantee_role IN SELECT DISTINCT a.grantee::regrole FROM pg_proc p,LATERAL aclexplode(p.proacl) a
      WHERE p.oid=fn AND a.grantee<>p.proowner LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s',fn,grantee_role);
    END LOOP;
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.simhub_store_pit_fact_v1(text,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
