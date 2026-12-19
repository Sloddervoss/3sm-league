-- Stop worker and disable lineV1 delivery first. Retain all evidence.
-- Never restart the pre-guard worker with lineV1 jobs in the queue.
BEGIN;
SET LOCAL ROLE supabase_admin;
SET LOCAL lock_timeout = '2s';
-- Keep both transition-table projections intact except for the delivery witness.
DO $capture$
DECLARE
  target regprocedure;
  body text;
  old_field text := $a$'observation', n.observation$a$;
  new_field text := $b$'fuel_delivery', pitwall_learning.fuel_delivery_witness(
            n.device_id,n.delivered_session_id,n.observed_session_id,n.ended_at,true,n.current_driver_name),
          'observation', n.observation$b$;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'pitwall_learning.capture_lap_summaries_insert()'::regprocedure,
    'pitwall_learning.capture_lap_summaries_update()'::regprocedure] LOOP
    body := pg_get_functiondef(target);
    IF cardinality(string_to_array(body, new_field)) <> 2 THEN
      RAISE EXCEPTION 'Unexpected fuel capture projection: %', target;
    END IF;
    EXECUTE replace(body,new_field,old_field);
  END LOOP;
END $capture$;

CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_source(p_job uuid,p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $fn$
DECLARE r pitwall_learning.source_revisions%ROWTYPE; a pitwall_learning.account_policy%ROWTYPE;
        seen_at timestamptz; collection_at timestamptz;
BEGIN
 IF NOT pitwall_learning.fuel_worker_allowed() THEN RETURN NULL; END IF;
 SELECT s.* INTO r FROM pitwall_learning.jobs j JOIN pitwall_learning.source_revisions s ON s.id=j.source_revision_id
 WHERE j.id=p_job AND j.kind='source_validate' AND j.status='leased' AND j.lease_token=p_lease
   AND j.lease_expires_at>clock_timestamp() AND s.source_kind='lap_summary';
 IF NOT FOUND OR r.owner_user_id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO a FROM pitwall_learning.account_policy WHERE owner_user_id=r.owner_user_id;
 IF NOT FOUND OR NOT(a.capture_enabled AND a.personal_fit_enabled) OR a.policy_version<>r.account_policy_version
   OR NOT EXISTS(SELECT 1 FROM auth.users WHERE id=r.owner_user_id) THEN RETURN NULL; END IF;
 -- Per-source-device capability. A mixed-version account (new binding plus an
 -- old spare PC) must not let the old device's rows become training examples.
 -- The row must still belong to the same owner and the source device must have
 -- reported a capable connector version. Missing telemetry/version = refused.
 IF NOT EXISTS(
   SELECT 1 FROM public.simhub_telemetry_latest t
   WHERE t.device_id::text=r.device_id
     AND t.owner_user_id=r.owner_user_id
     AND pitwall_learning.connector_supports_fuel_learning(t.connector_version)
 ) THEN RETURN NULL; END IF;
 SELECT greatest(fuel_collection_started_at,a.created_at,a.updated_at) INTO collection_at
 FROM pitwall_learning.runtime_settings WHERE id=1;
 INSERT INTO pitwall_learning.fuel_visibility(source_revision_id,owner_user_id,policy_version)
 VALUES(r.id,r.owner_user_id,a.policy_version) ON CONFLICT DO NOTHING;
 SELECT first_visible_at INTO seen_at FROM pitwall_learning.fuel_visibility WHERE source_revision_id=r.id;
 RETURN jsonb_build_object('id',r.id,'owner',r.owner_user_id,'device',r.device_id,
  'policyVersion',a.policy_version,'knownAt',ceil(extract(epoch FROM seen_at)*1000),
  'collectionStartedAt',ceil(extract(epoch FROM collection_at)*1000),'allowed',true,
  'superseded',EXISTS(SELECT 1 FROM pitwall_learning.source_revisions s
    WHERE s.source_kind=r.source_kind AND s.device_id=r.device_id AND s.source_uid=r.source_uid
    AND (s.record_revision>r.record_revision OR (s.record_revision=r.record_revision AND s.content_hash<>r.content_hash)))
    OR r.quality_reasons && ARRAY['late_delivery','clock_skew','source_hash_revision_conflict','stale_revision_delivered_late'],
  'payload',r.payload);
END $fn$;

CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_server_source(p_job uuid, p_lease uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pitwall_learning', 'public', 'pg_temp'
AS $function$
DECLARE
  r pitwall_learning.source_revisions%ROWTYPE;
  v pitwall_learning.fuel_visibility%ROWTYPE;
  a pitwall_learning.account_policy%ROWTYPE;
  lap public.simhub_lap_summaries%ROWTYPE;
  identity jsonb;
  collection_at timestamptz;
  driver text;
  car text;
  track double precision;
  layout text;
  seen_at timestamptz;
  samples numeric;
  max_gap numeric;
  valid_seconds numeric;
  lap_seconds numeric;
  fuel_start numeric;
  fuel_end numeric;
  used numeric;
  session_type text;
BEGIN
  IF NOT pitwall_learning.fuel_worker_allowed() THEN RETURN NULL; END IF;

  SELECT s.* INTO r
    FROM pitwall_learning.jobs j
    JOIN pitwall_learning.source_revisions s ON s.id = j.source_revision_id
   WHERE j.id = p_job AND j.kind = 'source_validate' AND j.status = 'leased'
     AND j.lease_token = p_lease AND j.lease_expires_at > clock_timestamp()
     AND s.source_kind = 'lap_summary';
  IF NOT FOUND OR r.owner_user_id IS NULL THEN RETURN NULL; END IF;

  SELECT * INTO v FROM pitwall_learning.fuel_visibility WHERE source_revision_id = r.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  seen_at := v.first_visible_at;

  SELECT * INTO a FROM pitwall_learning.account_policy WHERE owner_user_id = r.owner_user_id;
  IF NOT FOUND OR NOT (a.capture_enabled AND a.personal_fit_enabled)
     OR a.policy_version <> r.account_policy_version
     OR v.policy_version <> a.policy_version
     OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = r.owner_user_id) THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.simhub_telemetry_latest t
     WHERE t.device_id::text = r.device_id
       AND t.owner_user_id = r.owner_user_id
       AND pitwall_learning.connector_supports_fuel_learning(t.connector_version)
  ) THEN RETURN NULL; END IF;

  SELECT greatest(fuel_collection_started_at, a.created_at, a.updated_at) INTO collection_at
    FROM pitwall_learning.runtime_settings WHERE id = 1;
  IF collection_at IS NULL THEN RETURN NULL; END IF;

  SELECT * INTO lap FROM public.simhub_lap_summaries WHERE summary_uid = r.source_uid;
  IF NOT FOUND OR lap.complete IS NOT TRUE THEN RETURN NULL; END IF;
  IF lap.pit_lap IS TRUE OR lap.driver_changed IS TRUE THEN RETURN NULL; END IF;
  IF lap.invalid_reasons IS NOT NULL AND array_length(lap.invalid_reasons, 1) > 0 THEN RETURN NULL; END IF;
  IF coalesce(lap.fuel_added_litres_observed, 0) <> 0 THEN RETURN NULL; END IF;

  samples := (lap.coverage #>> '{fuel,sampleCount}')::numeric;
  max_gap := (lap.coverage #>> '{fuel,maxGapSeconds}')::numeric;
  valid_seconds := (lap.coverage #>> '{fuel,validDurationSeconds}')::numeric;
  IF samples IS NULL OR samples < 2 THEN RETURN NULL; END IF;
  IF max_gap IS NULL OR max_gap < 0 OR max_gap > 1 THEN RETURN NULL; END IF;
  IF valid_seconds IS NULL OR valid_seconds <= 0 THEN RETURN NULL; END IF;

  IF lap.started_at IS NULL OR lap.ended_at IS NULL OR lap.lap_number IS NULL OR lap.lap_number < 1 THEN RETURN NULL; END IF;
  lap_seconds := extract(epoch FROM (lap.ended_at - lap.started_at));
  IF lap_seconds <= 0 OR lap_seconds > 1800 THEN RETURN NULL; END IF;
  IF valid_seconds < 0.98 * lap_seconds OR valid_seconds > lap_seconds + 1 THEN RETURN NULL; END IF;

  fuel_start := lap.fuel_start_litres;
  fuel_end := lap.fuel_end_litres;
  IF fuel_start IS NULL OR fuel_end IS NULL THEN RETURN NULL; END IF;
  used := fuel_start - fuel_end;
  IF used < 0.2 OR used > 15 THEN RETURN NULL; END IF;

  SELECT t.v3_normalized -> 'identity', t.v3_normalized #>> '{session,sessionType}'
    INTO identity, session_type
    FROM public.simhub_telemetry_latest t
   WHERE t.device_id::text = r.device_id
     AND t.owner_user_id = r.owner_user_id
     AND t.v3_normalized ->> 'transportSessionId' = lap.delivered_session_id
     AND nullif(t.v3_normalized #>> '{session,observedSessionId}', '') = lap.observed_session_id
   LIMIT 1;
  IF identity IS NULL THEN RETURN NULL; END IF;

  -- A delayed lap may have been captured in practice and delivered during the race.
  -- The immutable lap's observed session must match; no transport-only fallback.
  IF lower(btrim(coalesce(session_type, ''))) <> 'race' THEN RETURN NULL; END IF;
  session_type := 'Race';

  car := nullif(identity ->> 'carId', '');
  layout := coalesce(nullif(identity ->> 'trackConfig', ''), 'default');
  BEGIN
    track := (identity ->> 'trackId')::numeric;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
  IF car IS NULL OR char_length(car) > 120 THEN RETURN NULL; END IF;
  IF track IS NULL OR track < 0 OR track <> floor(track) THEN RETURN NULL; END IF;
  IF char_length(layout) > 120 THEN RETURN NULL; END IF;

  driver := coalesce(nullif(lap.current_driver_name, ''), nullif(identity ->> 'currentDriverName', ''),
                     nullif(identity ->> 'currentDriverId', ''));
  IF driver IS NULL OR char_length(driver) > 120 OR btrim(driver) <> driver THEN RETURN NULL; END IF;

  IF extract(epoch FROM lap.started_at) * 1000 < ceil(extract(epoch FROM collection_at) * 1000) + 1 THEN
    RETURN NULL;
  END IF;
  IF seen_at IS NULL OR seen_at < lap.ended_at OR seen_at - lap.ended_at > interval '5 minutes' THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'id', r.id,
    'owner', r.owner_user_id,
    'device', r.device_id,
    'policyVersion', a.policy_version,
    'knownAt', ceil(extract(epoch FROM seen_at) * 1000),
    'collectionStartedAt', ceil(extract(epoch FROM collection_at) * 1000),
    'allowed', true,
    'superseded', false,
    'driver', driver,
    'car', car,
    'track', track::bigint,
    'layout', layout,
    'sessionType', session_type,
    'sessionKey', lap.delivered_session_id || ':' || lap.observed_session_id,
    'lap', lap.lap_number,
    'startedAt', ceil(extract(epoch FROM lap.started_at) * 1000),
    'endedAt', ceil(extract(epoch FROM lap.ended_at) * 1000),
    'samples', samples::bigint,
    'maxGapSeconds', max_gap,
    'validDurationSeconds', valid_seconds,
    'lapDurationSeconds', lap_seconds,
    'fuelStartLitres', fuel_start,
    'fuelEndLitres', fuel_end
  );
END
$function$;

CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_record(p_job uuid,p_lease uuid,p_data jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $fn$
DECLARE s jsonb;
BEGIN
 s:=pitwall_learning.fuel_worker_source(p_job,p_lease);
 IF s IS NULL OR s->>'superseded'='true' OR jsonb_typeof(p_data)<>'object' OR pg_column_size(p_data)>4096
   OR p_data->>'revision' IS DISTINCT FROM s->>'id'
   OR p_data->>'owner' IS DISTINCT FROM s->>'owner'
   OR p_data->>'device' IS DISTINCT FROM s->>'device'
   OR p_data->'policyVersion' IS DISTINCT FROM s->'policyVersion'
   OR p_data->'knownAt' IS DISTINCT FROM s->'knownAt'
   OR s#>'{payload,observation,version}' IS DISTINCT FROM '2'::jsonb
   OR s#>'{payload,observation,fuelQuality,pitRoad}' IS DISTINCT FROM 'false'::jsonb
   OR s#>'{payload,observation,fuelQuality,refuel}' IS DISTINCT FROM 'false'::jsonb
   OR s#>'{payload,observation,fuelQuality,resetOrTow}' IS DISTINCT FROM 'false'::jsonb
   OR s#>'{payload,observation,fuelQuality,driverChanged}' IS DISTINCT FROM 'false'::jsonb
   OR p_data#>>'{scope,driver}' IS DISTINCT FROM s#>>'{payload,observation,fuelQuality,driverId}'
   OR p_data->'lap' IS DISTINCT FROM s#>'{payload,lap_number}'
   OR (p_data->>'session')::jsonb IS DISTINCT FROM jsonb_build_array(
       s#>'{payload,observation,context,sessionUniqueId}',s#>'{payload,observation,context,sessionNumber}')
   OR (p_data->>'context')::jsonb IS DISTINCT FROM jsonb_build_array(s->'owner',s->'device',
       s#>'{payload,observation,fuelQuality,driverId}',s#>'{payload,observation,context,carId}',
       s#>'{payload,observation,context,trackId}',s#>'{payload,observation,context,trackConfig}')
   OR (p_data->>'startedAt')::numeric IS DISTINCT FROM floor(extract(epoch FROM (s#>>'{payload,started_at}')::timestamptz)*1000)
   OR (p_data->>'endedAt')::numeric IS DISTINCT FROM floor(extract(epoch FROM (s#>>'{payload,ended_at}')::timestamptz)*1000)
   OR abs((p_data->>'usedLitres')::double precision-
       ((s#>>'{payload,fuel_start_litres}')::double precision-(s#>>'{payload,fuel_end_litres}')::double precision))>1e-9
   OR jsonb_typeof(p_data->'scope')<>'object' OR jsonb_typeof(p_data->'context')<>'string'
   OR jsonb_typeof(p_data->'session')<>'string' OR jsonb_typeof(p_data->'lap')<>'number'
   OR jsonb_typeof(p_data->'usedLitres') IS DISTINCT FROM 'number'
   OR (p_data->>'usedLitres')::numeric NOT BETWEEN 0.2 AND 15 THEN RETURN false; END IF;
 -- The trusted worker computes qualification; SQL still pins owner/device/source/lease and immutable result.
 UPDATE pitwall_learning.fuel_visibility SET qualified_data=p_data
 WHERE source_revision_id=(s->>'id')::uuid AND qualified_data IS NULL;
 RETURN EXISTS(SELECT 1 FROM pitwall_learning.fuel_visibility
               WHERE source_revision_id=(s->>'id')::uuid AND qualified_data=p_data);
END $fn$;

CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_record_server(
  p_job uuid,
  p_lease uuid,
  p_data jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pitwall_learning', 'pg_temp'
AS $fn$
DECLARE
  s jsonb;
  used numeric;
  started numeric;
  ended numeric;
BEGIN
  s := pitwall_learning.fuel_worker_server_source(p_job, p_lease);
  IF s IS NULL OR s ->> 'superseded' IS DISTINCT FROM 'false' THEN
    RETURN false;
  END IF;

  -- Shape first, so a malformed observation can never reach a cast.
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' OR pg_column_size(p_data) > 4096 THEN
    RETURN false;
  END IF;
  IF jsonb_typeof(p_data -> 'lap') IS DISTINCT FROM 'number'
     OR jsonb_typeof(p_data -> 'usedLitres') IS DISTINCT FROM 'number'
     OR jsonb_typeof(p_data -> 'startedAt') IS DISTINCT FROM 'number'
     OR jsonb_typeof(p_data -> 'endedAt') IS DISTINCT FROM 'number'
     OR jsonb_typeof(p_data -> 'knownAt') IS DISTINCT FROM 'number'
     OR jsonb_typeof(p_data -> 'policyVersion') IS DISTINCT FROM 'number'
     OR jsonb_typeof(p_data -> 'context') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_data -> 'session') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_data -> 'scope') IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  -- Identity of the source facts, exactly as the SQL function resolved them.
  IF p_data ->> 'revision' IS DISTINCT FROM s ->> 'id'
     OR p_data ->> 'owner' IS DISTINCT FROM s ->> 'owner'
     OR p_data ->> 'device' IS DISTINCT FROM s ->> 'device'
     OR (p_data -> 'policyVersion') IS DISTINCT FROM (s -> 'policyVersion')
     OR p_data -> 'lap' IS DISTINCT FROM s -> 'lap' THEN
    RETURN false;
  END IF;

  started := (p_data ->> 'startedAt')::numeric;
  ended := (p_data ->> 'endedAt')::numeric;
  IF started IS DISTINCT FROM (s ->> 'startedAt')::numeric
     OR ended IS DISTINCT FROM (s ->> 'endedAt')::numeric
     OR (p_data ->> 'knownAt')::numeric IS DISTINCT FROM (s ->> 'knownAt')::numeric THEN
    RETURN false;
  END IF;

  used := (p_data ->> 'usedLitres')::numeric;
  IF used NOT BETWEEN 0.2 AND 15 THEN
    RETURN false;
  END IF;
  IF abs(used - ((s ->> 'fuelStartLitres')::numeric - (s ->> 'fuelEndLitres')::numeric)) > 0.000001 THEN
    RETURN false;
  END IF;

  -- Context and session arrays are the grouping keys of the shared window, so
  -- they must be exactly what the facts produce.
  IF (p_data ->> 'context')::jsonb IS DISTINCT FROM jsonb_build_array(
        s -> 'owner', s -> 'device', s ->> 'driver', s ->> 'car', s -> 'track', s ->> 'layout') THEN
    RETURN false;
  END IF;
  IF (p_data ->> 'session')::jsonb IS DISTINCT FROM jsonb_build_array(s ->> 'sessionKey') THEN
    RETURN false;
  END IF;
  IF p_data #>> '{scope,driver}' IS DISTINCT FROM s ->> 'driver'
     OR p_data #>> '{scope,car}' IS DISTINCT FROM s ->> 'car'
     OR p_data #>> '{scope,layout}' IS DISTINCT FROM s ->> 'layout'
     OR (p_data #>> '{scope,track}')::numeric IS DISTINCT FROM (s ->> 'track')::numeric THEN
    RETURN false;
  END IF;

  UPDATE pitwall_learning.fuel_visibility
     SET qualified_data = p_data
   WHERE source_revision_id = (s ->> 'id')::uuid
     AND qualified_data IS NULL;

  -- Idempotent replay: a second pass over the same lap must succeed even though
  -- an earlier pass stored an equal observation (litres are compared as
  -- numbers, not as jsonb, so float noise from a different producer cannot turn
  -- a valid re-run into a failed job).
  RETURN EXISTS (
    SELECT 1 FROM pitwall_learning.fuel_visibility
     WHERE source_revision_id = (s ->> 'id')::uuid
       AND qualified_data IS NOT NULL
       AND qualified_data ->> 'revision' IS NOT DISTINCT FROM s ->> 'id'
       AND (qualified_data ->> 'knownAt')::numeric IS NOT DISTINCT FROM (s ->> 'knownAt')::numeric
       AND (qualified_data ->> 'usedLitres')::numeric = used);
END
$fn$;

DROP FUNCTION pitwall_learning.fuel_bound_route(pitwall_learning.source_revisions);
DROP FUNCTION pitwall_learning.fuel_delivery_witness(text,text,text,timestamptz,boolean,text);
DROP TRIGGER fuel_keep_line ON public.simhub_lap_summaries;
DROP FUNCTION pitwall_learning.fuel_keep_line();
DROP FUNCTION pitwall_learning.fuel_has_line(text,uuid,uuid);
DROP INDEX pitwall_learning.fuel_pending_line_idx;
COMMIT;
