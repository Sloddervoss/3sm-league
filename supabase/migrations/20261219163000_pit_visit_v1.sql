-- Deploy before enabling either Edge route. The matching rollback is a safe
-- disable, not a downgrade of history: legacy uniqueness cannot encode two
-- distinct UIDs with identical measurements. Re-applying reopens the RPCs.
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE pitwall_learning.pit_loss_v2
  ADD COLUMN IF NOT EXISTS visit_uid uuid,
  ADD COLUMN IF NOT EXISTS visit_body jsonb,
  ADD COLUMN IF NOT EXISTS visit_exit_at timestamptz,
  ADD COLUMN IF NOT EXISTS visit_epoch timestamptz;

-- PostgreSQL generates (and truncates) the old constraint name.
DO $$
DECLARE old_key name;
BEGIN
  SELECT conname INTO old_key FROM pg_constraint
  WHERE conrelid='pitwall_learning.pit_loss_v2'::regclass AND contype='u'
    AND pg_get_constraintdef(oid)='UNIQUE (owner_user_id, driver, car, track_id, race, entry_pct, exit_pct, lane_seconds)';
  IF FOUND THEN
    EXECUTE format('ALTER TABLE pitwall_learning.pit_loss_v2 DROP CONSTRAINT %I',old_key);
    ALTER TABLE pitwall_learning.pit_loss_v2 ADD CONSTRAINT pit_visit_complete
      CHECK (num_nonnulls(visit_uid,visit_body,visit_exit_at,visit_epoch) IN (0,4));
  ELSIF to_regclass('pitwall_learning.pit_visit_legacy_key') IS NULL THEN
    RAISE EXCEPTION 'Unexpected pit loss uniqueness';
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS pit_visit_legacy_key ON pitwall_learning.pit_loss_v2
  (owner_user_id,driver,car,track_id,race,entry_pct,exit_pct,lane_seconds) WHERE visit_uid IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pit_visit_device_key ON pitwall_learning.pit_loss_v2(device_id,visit_uid)
  WHERE visit_uid IS NOT NULL;

-- A tied timestamp or a subsequent deletion must not reopen an evicted UID.
-- Keep no payload here; expire markers on the next prune for that owner.
CREATE TABLE IF NOT EXISTS pitwall_learning.retired_pit_visit_v1 (
  owner_user_id uuid NOT NULL REFERENCES pitwall_learning.account_policy(owner_user_id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.simhub_devices(id) ON DELETE CASCADE,
  visit_uid uuid NOT NULL,
  exit_at timestamptz NOT NULL,
  PRIMARY KEY(device_id,visit_uid)
);
CREATE INDEX IF NOT EXISTS retired_pit_visit_age ON pitwall_learning.retired_pit_visit_v1(owner_user_id,exit_at);
ALTER TABLE pitwall_learning.retired_pit_visit_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pitwall_learning.retired_pit_visit_v1 FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION pitwall_learning.prune_pit_visit_v1(
  who uuid, pilot text, vehicle text, layout integer, policy integer, keep_days integer
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE cutoff timestamptz := clock_timestamp()-make_interval(days=>keep_days);
BEGIN
  DELETE FROM pitwall_learning.retired_pit_visit_v1 WHERE owner_user_id=who AND exit_at<cutoff;
  WITH recent AS (
    SELECT id, policy_version, coalesce(visit_exit_at,received_at) AS ended,
      row_number() OVER (ORDER BY coalesce(visit_exit_at,received_at) DESC,id DESC) AS pos
    FROM pitwall_learning.pit_loss_v2
    WHERE owner_user_id=who AND driver=pilot AND car=vehicle AND track_id=layout
  ), removed AS (
    DELETE FROM pitwall_learning.pit_loss_v2 WHERE id IN (
      SELECT id FROM recent WHERE pos>50 OR policy_version<>policy OR ended<cutoff
    ) RETURNING device_id,visit_uid,visit_exit_at
  ) INSERT INTO pitwall_learning.retired_pit_visit_v1(owner_user_id,device_id,visit_uid,exit_at)
    SELECT who,device_id,visit_uid,visit_exit_at FROM removed WHERE visit_uid IS NOT NULL AND visit_exit_at>=cutoff;
END $$;
REVOKE ALL ON FUNCTION pitwall_learning.prune_pit_visit_v1(uuid,text,text,integer,integer,integer)
  FROM PUBLIC,anon,authenticated,service_role;

-- Project only the old reader surface. Both existing readers still join the
-- active grant, and now use original exit for every sort, tie and cutoff.
CREATE OR REPLACE VIEW pitwall_learning.pit_visit_read_v1 WITH (security_invoker=true) AS
SELECT v.id,v.owner_user_id,v.device_id,v.policy_version,v.driver,v.car,v.track_id,v.race,
  coalesce(v.visit_exit_at,v.received_at) AS received_at,v.entry_pct,v.exit_pct,
  v.lane_seconds,v.standing_seconds,v.stretch_seconds
FROM pitwall_learning.pit_loss_v2 v
WHERE v.visit_uid IS NULL OR EXISTS (
  SELECT FROM pitwall_learning.account_policy a WHERE a.owner_user_id=v.owner_user_id AND a.updated_at=v.visit_epoch
);
REVOKE ALL ON pitwall_learning.pit_visit_read_v1 FROM PUBLIC,anon,authenticated,service_role;

-- Preserve installed ACLs and all other logic. The admin aggregate is optional
-- on installations without the intelligence migration. Refuse unknown bodies.
DO $adapt$
DECLARE fn regprocedure; body text; start_at integer; stop_at integer;
  call_prune text := 'PERFORM pitwall_learning.prune_pit_visit_v1(NEW.owner_user_id,pilot,vehicle,layout,policy,keep_days);';
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.pitwall_pit_loss_learned_v2(text,integer,text)'::regprocedure,
    to_regprocedure('public.admin_intelligence_v1()')] LOOP
    CONTINUE WHEN fn IS NULL;
    body := pg_get_functiondef(fn);
    CONTINUE WHEN position('FROM pitwall_learning.pit_visit_read_v1 v' in body)>0;
    IF cardinality(string_to_array(body,'FROM pitwall_learning.pit_loss_v2 v'))<>2
      OR position('JOIN pitwall_learning.pit_visit_grants a' in body)=0 THEN
      RAISE EXCEPTION 'Unexpected pit reader %',fn;
    END IF;
    EXECUTE replace(body,'FROM pitwall_learning.pit_loss_v2 v','FROM pitwall_learning.pit_visit_read_v1 v');
  END LOOP;
  body := pg_get_functiondef('pitwall_learning.capture_pit_loss_v2()'::regprocedure);
  IF position(call_prune in body)=0 THEN
    start_at := position('DELETE FROM pitwall_learning.pit_loss_v2 WHERE id IN (' in body);
    stop_at := position(E'\n  END IF;\n  RETURN NEW;\nEXCEPTION' in body);
    IF start_at=0 OR stop_at<=start_at OR position('recent WHERE pos > 50' in body)=0 THEN
      RAISE EXCEPTION 'Unexpected legacy pit prune';
    END IF;
    EXECUTE overlay(body placing call_prune from start_at for stop_at-start_at);
  END IF;
END $adapt$;

CREATE FUNCTION public.simhub_pit_visit_grant_v1(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '50ms' AS $$
DECLARE answer jsonb;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;
  IF (p_token_hash COLLATE "C" ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('deviceId',g.device_id,'ownerUserId',g.owner_user_id,'policyVersion',g.policy_version,
    'policyUpdatedAt',to_char(g.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) INTO answer
  FROM public.simhub_devices d JOIN pitwall_learning.pit_visit_grants g
    ON g.device_id=d.id AND g.owner_user_id=d.owner_user_id
  WHERE d.token_hash=p_token_hash AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())
    AND g.policy_version IN (1,2) AND g.updated_at<=clock_timestamp() FOR SHARE OF d,g;
  RETURN answer;
END $$;

CREATE FUNCTION pitwall_learning.valid_pit_visit_v1(v jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  fields text[] := ARRAY['visitUid','revision','transportSessionId','observedSessionId','segmentId','currentDriverId',
    'carId','trackId','trackConfig','playerCarIdx','connectorVersion','policyVersion','policyUpdatedAt','sessionType',
    'sessionState','isInCar','isStartSequence','entry','exit','laneSeconds','standingSeconds','stretchSeconds','jumped','skipped'];
  flank text[] := ARRAY['capturedAt','sessionTimeSeconds','lapDistancePct','onPitRoad'];
  item jsonb; k text; observed text := v->>'observedSessionId';
  lane numeric; standing numeric; stretch numeric; pct numeric;
  stamp text; moment timestamptz;
BEGIN
  IF jsonb_typeof(v) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF NOT (v ?& fields AND v-fields='{}'::jsonb) THEN RETURN false; END IF;
  IF (v->'revision'='1'::jsonb AND v->'policyVersion' IN ('1'::jsonb,'2'::jsonb)
      AND v->'sessionType'='"Race"'::jsonb AND v->'sessionState'='"racing"'::jsonb
      AND v->'isInCar'='true'::jsonb AND v->'isStartSequence'='false'::jsonb
      AND v->'jumped'='false'::jsonb AND v->'skipped'='null'::jsonb
      AND (v->>'visitUid') COLLATE "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      AND (v->>'transportSessionId') COLLATE "C" ~ '^simhub-[0-9a-f]{32}$'
      AND observed COLLATE "C" ~ '^sim-(sub|event|uid)[1-9][0-9]{0,9}-s(0|[1-9][0-9]{0,3})$'
      AND substring(observed from '([0-9]+)-s')::bigint<=2147483647 AND substring(observed from '-s([0-9]+)$')::integer<=1000
      AND (v->>'segmentId') COLLATE "C" ~ '^seg-[0-9a-f]{12}$'
      AND (v->>'connectorVersion') COLLATE "C" ~ '^[0-9]{1,5}([.][0-9]{1,5}){3}$'
      AND jsonb_typeof(v->'trackId')='number' AND (v->'trackId')::numeric BETWEEN 1 AND 2147483647
      AND (v->'trackId')::numeric=trunc((v->'trackId')::numeric)
      AND jsonb_typeof(v->'playerCarIdx')='number' AND (v->'playerCarIdx')::numeric BETWEEN 0 AND 127
      AND (v->'playerCarIdx')::numeric=trunc((v->'playerCarIdx')::numeric)) IS NOT TRUE THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['currentDriverId','carId','trackConfig'] LOOP
    CONTINUE WHEN k='trackConfig' AND v->k='null'::jsonb;
    IF (jsonb_typeof(v->k)='string' AND length(v->>k) BETWEEN 1 AND 120
      AND (v->>k) COLLATE "C" !~ U&'[\0001-\001F\007F-\009F]'
      AND btrim(v->>k,U&' \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')=v->>k)
      IS NOT TRUE THEN RETURN false; END IF;
  END LOOP;
  FOREACH k IN ARRAY ARRAY['entry','exit'] LOOP
    item := v->k;
    IF jsonb_typeof(item) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
    IF (item ?& flank AND item-flank='{}'::jsonb AND item->'onPitRoad'=to_jsonb(k='entry')
      AND jsonb_typeof(item->'sessionTimeSeconds')='number' AND (item->'sessionTimeSeconds')::numeric BETWEEN 0 AND 604800
      AND jsonb_typeof(item->'lapDistancePct')='number') IS NOT TRUE THEN RETURN false; END IF;
    pct := (item->'lapDistancePct')::numeric;
    IF pct NOT BETWEEN 0 AND 1 OR pct<>round(pct,5) THEN RETURN false; END IF;
  END LOOP;
  FOREACH stamp IN ARRAY ARRAY[v->>'policyUpdatedAt',v#>>'{entry,capturedAt}',v#>>'{exit,capturedAt}'] LOOP
    IF (stamp COLLATE "C" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$') IS NOT TRUE THEN RETURN false; END IF;
    moment := stamp::timestamptz;
    IF to_char(moment AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')<>stamp THEN RETURN false; END IF;
  END LOOP;
  lane := (v->'laneSeconds')::numeric;
  standing := (v->'standingSeconds')::numeric;
  stretch := (v->'stretchSeconds')::numeric;
  RETURN (lane BETWEEN 3 AND 300 AND lane=round(lane,3)
    AND standing BETWEEN 0 AND 180 AND standing<lane AND standing=round(standing,3)
    AND (stretch IS NULL OR (stretch>0 AND stretch<lane AND stretch=round(stretch,3)))
    AND abs((v#>'{exit,sessionTimeSeconds}')::numeric-(v#>'{entry,sessionTimeSeconds}')::numeric-lane)<=0.000501
    AND mod((v#>'{entry,lapDistancePct}')::numeric,1)<>mod((v#>'{exit,lapDistancePct}')::numeric,1)
    AND (v->>'policyUpdatedAt')::timestamptz<=(v#>>'{entry,capturedAt}')::timestamptz
    AND (v#>>'{entry,capturedAt}')::timestamptz<moment AND moment<=statement_timestamp()+interval '60 seconds') IS TRUE;
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;

CREATE FUNCTION public.simhub_store_pit_visit_v1(p_token_hash text,p_visit jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '100ms' AS $$
DECLARE
  d public.simhub_devices%ROWTYPE;
  g pitwall_learning.pit_visit_grants%ROWTYPE;
  saved pitwall_learning.pit_loss_v2%ROWTYPE;
  uid uuid; ended timestamptz; pilot text; vehicle text; layout integer;
  result text := 'duplicate';
  minimum_version text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE insufficient_privilege; END IF;
  SELECT * INTO d FROM public.simhub_devices WHERE token_hash=p_token_hash
    AND p_token_hash COLLATE "C" ~ '^[0-9a-f]{64}$' FOR SHARE;
  IF NOT FOUND OR d.revoked_at IS NOT NULL OR d.expires_at<=clock_timestamp() THEN
    RETURN '{"error":"invalid_device"}';
  END IF;
  -- FOR SHARE on this inner-join view locks device, account and runtime.
  SELECT * INTO g FROM pitwall_learning.pit_visit_grants
    WHERE device_id=d.id AND owner_user_id=d.owner_user_id FOR SHARE;
  IF d.expires_at<=clock_timestamp() THEN RETURN '{"error":"invalid_device"}'; END IF;
  IF NOT FOUND OR g.policy_version NOT IN (1,2) THEN RETURN '{"error":"policy_denied"}'; END IF;
  IF pitwall_learning.valid_pit_visit_v1(p_visit) IS NOT TRUE THEN RETURN '{"error":"invalid_payload"}'; END IF;
  IF g.policy_version IS DISTINCT FROM (p_visit->'policyVersion')::integer
    OR g.updated_at IS DISTINCT FROM (p_visit->>'policyUpdatedAt')::timestamptz
    OR g.updated_at>clock_timestamp()
  THEN RETURN '{"error":"policy_denied"}'; END IF;

  -- Require 20261219030000. A row lock cannot exclude the first hold INSERT.
  -- Lock only the two rarely written policy tables, not the entire lookup
  -- view. Concurrent stores and .11 reads remain compatible. The separate
  -- SELECT needs a fresh snapshot after locking, not a transaction snapshot.
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RETURN '{"error":"unavailable"}';
  END IF;
  LOCK TABLE simhub_updates.policy, simhub_updates.holds IN SHARE MODE NOWAIT;
  SELECT minimum INTO minimum_version FROM public.simhub_ingest_devices WHERE id=d.id;
  IF NOT FOUND THEN RETURN '{"error":"unavailable"}'; END IF;
  IF simhub_updates.parts(p_visit->>'connectorVersion') < simhub_updates.parts(minimum_version) THEN
    RETURN '{"error":"connector_update_required"}';
  END IF;
  IF (p_visit#>>'{entry,capturedAt}')::timestamptz<clock_timestamp()-make_interval(days=>g.retention_source_days)
  THEN RETURN '{"error":"visit_out_of_window"}'; END IF;
  IF NOT pg_try_advisory_xact_lock(143500,hashtext(d.owner_user_id::text)) THEN RETURN '{"error":"unavailable"}'; END IF;

  uid := (p_visit->>'visitUid')::uuid;
  pilot := p_visit->>'currentDriverId'; vehicle := p_visit->>'carId'; layout := (p_visit->'trackId')::integer;
  ended := (p_visit#>>'{exit,capturedAt}')::timestamptz;
  SELECT * INTO saved FROM pitwall_learning.pit_loss_v2 WHERE device_id=d.id AND visit_uid=uid FOR UPDATE;
  IF FOUND THEN
    IF saved.owner_user_id<>d.owner_user_id OR saved.visit_body IS DISTINCT FROM p_visit THEN
      RETURN '{"error":"visit_conflict"}';
    END IF;
  ELSE
    IF EXISTS (SELECT FROM pitwall_learning.retired_pit_visit_v1 WHERE device_id=d.id AND visit_uid=uid)
      OR EXISTS (SELECT FROM pitwall_learning.pit_loss_v2
        WHERE owner_user_id=d.owner_user_id AND driver=pilot AND car=vehicle AND track_id=layout
        AND coalesce(visit_exit_at,received_at)>ended OFFSET 49)
    THEN RETURN '{"error":"visit_out_of_window"}'; END IF;
    INSERT INTO pitwall_learning.pit_loss_v2(owner_user_id,device_id,policy_version,driver,car,track_id,race,
      received_at,entry_pct,exit_pct,lane_seconds,standing_seconds,stretch_seconds,visit_uid,visit_body,visit_exit_at,visit_epoch)
    VALUES (d.owner_user_id,d.id,g.policy_version,pilot,vehicle,layout,p_visit->>'observedSessionId',clock_timestamp(),
      mod((p_visit#>'{entry,lapDistancePct}')::numeric,1),mod((p_visit#>'{exit,lapDistancePct}')::numeric,1),
      (p_visit->'laneSeconds')::numeric,(p_visit->'standingSeconds')::numeric,(p_visit->'stretchSeconds')::numeric,
      uid,p_visit,ended,g.updated_at);
    PERFORM pitwall_learning.prune_pit_visit_v1(d.owner_user_id,pilot,vehicle,layout,g.policy_version,g.retention_source_days);
    SELECT * INTO STRICT saved FROM pitwall_learning.pit_loss_v2 WHERE device_id=d.id AND visit_uid=uid FOR UPDATE;
    result := 'inserted';
  END IF;
  IF saved.owner_user_id<>d.owner_user_id OR saved.visit_body IS DISTINCT FROM p_visit
    OR saved.visit_epoch IS DISTINCT FROM g.updated_at OR saved.visit_exit_at IS DISTINCT FROM ended
    OR saved.policy_version<>g.policy_version OR saved.driver<>pilot OR saved.car<>vehicle OR saved.track_id<>layout
    OR saved.race<>p_visit->>'observedSessionId' OR saved.entry_pct<>mod((p_visit#>'{entry,lapDistancePct}')::numeric,1)
    OR saved.exit_pct<>mod((p_visit#>'{exit,lapDistancePct}')::numeric,1) OR saved.lane_seconds<>(p_visit->'laneSeconds')::numeric
    OR saved.standing_seconds<>(p_visit->'standingSeconds')::numeric
    OR saved.stretch_seconds IS DISTINCT FROM (p_visit->'stretchSeconds')::numeric OR d.expires_at<=clock_timestamp()
  THEN RAISE EXCEPTION 'Pit visit readback failed'; END IF;
  RETURN jsonb_build_object('stored',true,'visitUid',uid,'revision',1,'result',result);
EXCEPTION WHEN lock_not_available THEN RETURN '{"error":"unavailable"}';
END $$;

REVOKE ALL ON FUNCTION public.simhub_pit_visit_grant_v1(text),public.simhub_store_pit_visit_v1(text,jsonb),
  pitwall_learning.valid_pit_visit_v1(jsonb) FROM PUBLIC,anon,authenticated,service_role;
-- Strip installation-specific default grants too, including group roles.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT DISTINCT c.oid::regclass AS target,a.grantee::regrole AS grantee FROM pg_class c,
    LATERAL aclexplode(c.relacl) a WHERE c.oid IN ('pitwall_learning.retired_pit_visit_v1'::regclass,
    'pitwall_learning.pit_visit_read_v1'::regclass) AND a.grantee<>c.relowner LOOP
    EXECUTE format('REVOKE ALL ON %s FROM %s',r.target,r.grantee);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS fn,a.grantee::regrole AS grantee FROM pg_proc p,
    LATERAL aclexplode(p.proacl) a WHERE p.oid IN ('public.simhub_pit_visit_grant_v1(text)'::regprocedure,
    'public.simhub_store_pit_visit_v1(text,jsonb)'::regprocedure,'pitwall_learning.valid_pit_visit_v1(jsonb)'::regprocedure,
    'pitwall_learning.prune_pit_visit_v1(uuid,text,text,integer,integer,integer)'::regprocedure)
    AND a.grantee<>p.proowner LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s',r.fn,r.grantee);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.simhub_pit_visit_grant_v1(text),public.simhub_store_pit_visit_v1(text,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
