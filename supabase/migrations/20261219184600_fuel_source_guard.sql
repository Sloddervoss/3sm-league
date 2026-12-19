-- Prospective only. Apply after lineV1 validation, with the old worker stopped;
-- start the matching worker afterwards. No backfill or new worker privileges.
BEGIN;
SET LOCAL ROLE supabase_admin;
SET LOCAL lock_timeout = '2s';

-- Keep a growing worker backlog out of the per-lap sequential read path.
CREATE INDEX fuel_pending_line_idx ON pitwall_learning.capture_batches
 USING gin (payload jsonb_path_ops)
 WHERE materialized_at IS NULL AND source_kind='lap_summary'
   AND payload @> '[{"payload":{"observation":{"lineV1":{}}}}]'::jsonb;

-- The public row may be replaced before the worker materializes its batch.
-- Check both sides of that atomic hand-off, including explicit replacements
-- with a different lap/segment. UNION terminates even for cyclic links.
CREATE FUNCTION pitwall_learning.fuel_has_line(device text, uid uuid, predecessor uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
 WITH RECURSIVE lineage(id) AS (
   SELECT unnest(array_remove(ARRAY[uid,predecessor],NULL))
   UNION
   SELECT l.supersedes_summary_uid FROM lineage a
   JOIN public.simhub_lap_summaries l ON l.device_id=device AND l.summary_uid=a.id
   WHERE l.supersedes_summary_uid IS NOT NULL
 )
 SELECT EXISTS (SELECT FROM lineage a JOIN public.simhub_lap_summaries l
   ON l.device_id=device AND l.summary_uid=a.id WHERE l.observation ? 'lineV1')
 OR EXISTS (SELECT FROM lineage a JOIN pitwall_learning.source_revisions x
   ON x.source_kind='lap_summary' AND x.device_id=device AND x.source_uid=a.id
   WHERE x.payload->'observation' ? 'lineV1')
 OR EXISTS (SELECT FROM pitwall_learning.capture_batches b CROSS JOIN lineage a
   WHERE b.materialized_at IS NULL AND b.source_kind='lap_summary'
   AND b.payload @> '[{"payload":{"observation":{"lineV1":{}}}}]'::jsonb
   AND b.payload @> jsonb_build_array(jsonb_build_object('device_id',device,'source_uid',a.id,
     'payload','{"observation":{"lineV1":{}}}'::jsonb)))
$fn$;
REVOKE ALL ON FUNCTION pitwall_learning.fuel_has_line(text,uuid,uuid)
 FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;

-- Cover set-based and single-row ingestion. Raise rather than silently skip
-- an INSERT: the fallback must reject this row, never ACK a phantom success.
CREATE FUNCTION pitwall_learning.fuel_keep_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
 IF (TG_OP='UPDATE' AND OLD.observation ? 'lineV1') OR
    pitwall_learning.fuel_has_line(NEW.device_id,NEW.summary_uid,NEW.supersedes_summary_uid) THEN
   RAISE EXCEPTION 'line evidence downgrade' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION pitwall_learning.fuel_keep_line()
 FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
CREATE TRIGGER fuel_keep_line BEFORE INSERT OR UPDATE ON public.simhub_lap_summaries
 FOR EACH ROW WHEN ((NEW.observation ? 'lineV1') IS NOT TRUE)
 EXECUTE FUNCTION pitwall_learning.fuel_keep_line();

-- latest is mutable. Witness the delivering frame inside the existing capture
-- transaction; never infer legacy eligibility retrospectively from a newer
-- frame. No frame, account or driver name is copied into the revision.
CREATE FUNCTION pitwall_learning.fuel_delivery_witness(
  device text, transport text, observed text, ended timestamptz, at_delivery boolean, lap_name text
) RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT md5(jsonb_build_array(t.owner_user_id, t.connector_version,
    t.v3_normalized->'observationPolicyRequested', transport, observed,
    t.v3_normalized#>'{identity,carId}', t.v3_normalized#>'{identity,trackId}',
    t.v3_normalized#>'{identity,trackConfig}', t.v3_normalized#>'{identity,currentDriverId}')::text)
  FROM public.simhub_telemetry_latest t
  JOIN public.simhub_devices d ON d.id=t.device_id AND d.owner_user_id=t.owner_user_id
  WHERE d.id=CASE WHEN device ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN device::uuid END
    AND d.revoked_at IS NULL AND d.device_status IN ('active_binding','active_unbound','inactive','active','bound')
    AND (NOT at_delivery OR t.received_at >= transaction_timestamp())
    AND t.received_at <= clock_timestamp() AND t.captured_at BETWEEN ended AND ended + interval '5 minutes'
    AND t.session_id=transport AND t.v3_normalized->>'transportSessionId'=transport
    AND t.v3_normalized#>>'{session,observedSessionId}'=observed
    AND observed ~ '^sim-(sub|event|uid)[1-9][0-9]{0,18}-s[0-9]{1,4}$'
    AND t.v3_normalized#>>'{session,sessionType}'='Race'
    -- Names are optional for v2. Compare in place, never hash or copy them.
    AND (lap_name IS NULL OR t.v3_normalized#>>'{identity,currentDriverName}' IS NULL
      OR lap_name=t.v3_normalized#>>'{identity,currentDriverName}')
    AND pitwall_learning.connector_supports_fuel_learning(t.connector_version)
    AND t.v3_normalized#>>'{source,connectorVersion}'=t.connector_version
$fn$;
REVOKE ALL ON FUNCTION pitwall_learning.fuel_delivery_witness(text,text,text,timestamptz,boolean,text)
  FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;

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
    IF cardinality(string_to_array(body, old_field)) <> 2 OR position(new_field in body)>0 THEN
      RAISE EXCEPTION 'Unexpected fuel capture projection: %', target;
    END IF;
    EXECUTE replace(body,old_field,new_field);
  END LOOP;
END $capture$;

-- Shared by BOTH readers and transitively both fill-once writers. The receipt
-- is a consistency check, not an authorization token. Recheck all live fences.
CREATE FUNCTION pitwall_learning.fuel_bound_route(r pitwall_learning.source_revisions)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
 SELECT CASE
   WHEN l.observation IS NULL AND NOT (r.payload ? 'observation')
     AND t.connector_version='0.7.6.11' AND l.record_revision=1 AND l.aggregation_version=1
     AND l.supersedes_summary_uid IS NULL
     AND t.v3_normalized->'observationPolicyRequested'='false'::jsonb
     AND nullif(l.current_driver_name,'')=t.v3_normalized#>>'{identity,currentDriverName}'
     AND nullif(t.v3_normalized#>>'{identity,trackConfig}','') IS NOT NULL
     THEN 'legacy11'
   WHEN l.observation->'version'='2'::jsonb AND NOT (l.observation ?| ARRAY['lineV1','pitRoad','refuel'])
     AND l.observation#>>'{driverNameContinuity,value}' IS DISTINCT FROM 'changed'
     AND rs.observation_enabled AND t.v3_normalized->'observationPolicyRequested'='true'::jsonb
     AND public.simhub_observation_v1_valid(l.observation)
     AND l.observation#>>'{capture,deviceId}'=r.device_id
     AND l.observation#>'{fuelQuality}' @> '{"pitRoad":false,"refuel":false,"resetOrTow":false,"driverChanged":false}'
     AND l.observation#>>'{fuelQuality,driverId}'=t.v3_normalized#>>'{identity,currentDriverId}'
     AND l.observation#>'{context,carId}'=t.v3_normalized#>'{identity,carId}'
     AND l.observation#>'{context,trackId}'=t.v3_normalized#>'{identity,trackId}'
     AND l.observation#>'{context,trackConfig}'=t.v3_normalized#>'{identity,trackConfig}'
     AND l.observation#>'{context,sessionUniqueId}' IS NOT NULL
     AND substring(l.observed_session_id from '-s([0-9]+)$') = l.observation#>>'{context,sessionNumber}'
     AND (l.observed_session_id NOT LIKE 'sim-uid%' OR l.observed_session_id =
       'sim-uid'||(l.observation#>>'{context,sessionUniqueId}')||'-s'||(l.observation#>>'{context,sessionNumber}'))
     AND (l.observation#>>'{interval,samples}')::numeric >= 2
     AND (l.observation#>>'{interval,maxGapSeconds}')::numeric BETWEEN 0 AND 1
     AND (l.observation#>>'{interval,edgeBeforeSeconds}')::numeric BETWEEN 0 AND 1
     AND (l.observation#>>'{interval,edgeAfterSeconds}')::numeric BETWEEN 0 AND 1
     AND (l.observation#>>'{interval,unknownSeconds}')::numeric BETWEEN 0 AND 1
     THEN 'v2' END
 FROM public.simhub_lap_summaries l
 JOIN public.simhub_devices d ON d.id::text=l.device_id AND d.owner_user_id=r.owner_user_id
 JOIN public.simhub_telemetry_latest t ON t.device_id=d.id AND t.owner_user_id=r.owner_user_id
 JOIN pitwall_learning.account_policy a ON a.owner_user_id=r.owner_user_id AND a.policy_version=r.account_policy_version
 JOIN pitwall_learning.runtime_settings rs ON rs.id=1 AND rs.capture_enabled AND rs.worker_enabled
 WHERE l.device_id=r.device_id AND l.summary_uid=r.source_uid AND l.record_revision=r.record_revision
   AND l.content_hash=r.content_hash AND l.received_at=r.source_received_at
   AND r.content_hash = CASE WHEN l.observation IS NULL THEN public.simhub_lap_row_hash(l)
                             ELSE public.simhub_lap_row_hash_v2(l) END
   AND r.owner_basis='device_owner_at_receipt' AND a.capture_enabled AND a.personal_fit_enabled
   AND a.policy_version IN (1,2)
   AND l.started_at>=d.paired_at AND l.started_at>greatest(a.created_at,a.updated_at,rs.fuel_collection_started_at)
   AND l.started_at>clock_timestamp()-make_interval(days=>a.retention_source_days)
   AND l.complete AND l.pit_lap IS NOT TRUE AND l.driver_changed IS NOT TRUE
   AND coalesce(cardinality(l.invalid_reasons),0)=0 AND coalesce(l.fuel_added_litres_observed,0)=0
   AND l.lap_number>=1 AND l.ended_at>l.started_at AND l.ended_at<=l.started_at+interval '30 minutes'
   AND l.fuel_start_litres-l.fuel_end_litres BETWEEN 0.2 AND 15
   AND nullif(l.segment_id,'') IS NOT NULL AND l.transport_session_id=l.delivered_session_id
   AND r.payload->>'fuel_delivery'=pitwall_learning.fuel_delivery_witness(
     l.device_id,l.delivered_session_id,l.observed_session_id,l.ended_at,false,l.current_driver_name)
   AND NOT pitwall_learning.fuel_has_line(l.device_id,l.summary_uid,l.supersedes_summary_uid)
   AND (r.payload - 'fuel_delivery') = jsonb_strip_nulls(to_jsonb(l) - ARRAY[
     'id','device_id','summary_uid','summary_id','current_driver_name','current_driver_id','transport_session_id',
     'received_at','record_revision','content_hash','supersedes_summary_uid','pit_visit_ids','wear_observation_ids'])
   AND NOT (r.quality_reasons && ARRAY['late_delivery','clock_skew','source_hash_revision_conflict','stale_revision_delivered_late'])
   AND NOT EXISTS (SELECT 1 FROM pitwall_learning.source_revisions x WHERE x.source_kind=r.source_kind
     AND x.device_id=r.device_id AND x.source_uid=r.source_uid AND x.record_revision>=r.record_revision AND x.id<>r.id)
   AND NOT EXISTS (SELECT 1 FROM public.simhub_lap_summaries x WHERE x.device_id=r.device_id
     AND (x.supersedes_summary_uid=r.source_uid OR (x.summary_uid<>r.source_uid
       AND x.segment_id=l.segment_id AND x.observed_session_id=l.observed_session_id AND x.lap_number=l.lap_number)))
$fn$;
REVOKE ALL ON FUNCTION pitwall_learning.fuel_bound_route(pitwall_learning.source_revisions)
  FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;

CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_source(p_job uuid,p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $fn$
DECLARE r pitwall_learning.source_revisions%ROWTYPE; a pitwall_learning.account_policy%ROWTYPE;
        route text; seen_at timestamptz; collection_at timestamptz;
BEGIN
 IF NOT pitwall_learning.fuel_worker_allowed() THEN RETURN NULL; END IF;
 SELECT s.* INTO r FROM pitwall_learning.jobs j JOIN pitwall_learning.source_revisions s ON s.id=j.source_revision_id
 WHERE j.id=p_job AND j.kind='source_validate' AND j.status='leased' AND j.lease_token=p_lease
   AND j.lease_expires_at>clock_timestamp() AND s.source_kind='lap_summary';
 IF NOT FOUND OR r.owner_user_id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO a FROM pitwall_learning.account_policy WHERE owner_user_id=r.owner_user_id;
 IF NOT FOUND OR NOT(a.capture_enabled AND a.personal_fit_enabled) OR a.policy_version<>r.account_policy_version
   OR NOT EXISTS(SELECT 1 FROM auth.users WHERE id=r.owner_user_id) THEN RETURN NULL; END IF;
 route:=pitwall_learning.fuel_bound_route(r);
 IF route IS NULL THEN RETURN NULL; END IF;
 SELECT greatest(fuel_collection_started_at,a.created_at,a.updated_at) INTO collection_at
 FROM pitwall_learning.runtime_settings WHERE id=1;
 INSERT INTO pitwall_learning.fuel_visibility(source_revision_id,owner_user_id,policy_version)
 VALUES(r.id,r.owner_user_id,a.policy_version) ON CONFLICT DO NOTHING;
 SELECT first_visible_at INTO seen_at FROM pitwall_learning.fuel_visibility WHERE source_revision_id=r.id
   AND owner_user_id=r.owner_user_id AND policy_version=r.account_policy_version;
 IF NOT FOUND OR seen_at < (r.payload->>'ended_at')::timestamptz
   OR seen_at > (r.payload->>'ended_at')::timestamptz + interval '5 minutes' THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('id',r.id,'owner',r.owner_user_id,'device',r.device_id,
  'policyVersion',a.policy_version,'knownAt',ceil(extract(epoch FROM seen_at)*1000),
  'collectionStartedAt',ceil(extract(epoch FROM collection_at)*1000),'allowed',true,
  'superseded',false,'route',route,'sessionType','Race','payload',r.payload);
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
  IF v.owner_user_id IS DISTINCT FROM r.owner_user_id OR
     pitwall_learning.fuel_bound_route(r) IS DISTINCT FROM 'legacy11' THEN RETURN NULL; END IF;
  seen_at := v.first_visible_at;

  SELECT * INTO a FROM pitwall_learning.account_policy WHERE owner_user_id = r.owner_user_id;
  IF NOT FOUND OR NOT (a.capture_enabled AND a.personal_fit_enabled)
     OR a.policy_version <> r.account_policy_version
     OR v.policy_version <> a.policy_version
     OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = r.owner_user_id) THEN
    RETURN NULL;
  END IF;

  SELECT greatest(fuel_collection_started_at, a.created_at, a.updated_at) INTO collection_at
    FROM pitwall_learning.runtime_settings WHERE id = 1;
  IF collection_at IS NULL THEN RETURN NULL; END IF;

  SELECT * INTO lap FROM public.simhub_lap_summaries WHERE summary_uid = r.source_uid
    AND device_id = r.device_id AND record_revision = r.record_revision AND content_hash = r.content_hash
    AND observation IS NULL;
  IF NOT FOUND OR lap.complete IS NOT TRUE THEN RETURN NULL; END IF;
  IF lap.pit_lap IS TRUE OR lap.driver_changed IS TRUE THEN RETURN NULL; END IF;
  IF lap.invalid_reasons IS NOT NULL AND array_length(lap.invalid_reasons, 1) > 0 THEN RETURN NULL; END IF;
  IF coalesce(lap.fuel_added_litres_observed, 0) <> 0 THEN RETURN NULL; END IF;

  samples := (lap.coverage #>> '{fuel,sampleCount}')::numeric;
  max_gap := (lap.coverage #>> '{fuel,maxGapSeconds}')::numeric;
  valid_seconds := (lap.coverage #>> '{fuel,validDurationSeconds}')::numeric;
  IF samples IS NULL OR samples <> trunc(samples) OR samples < 2 THEN RETURN NULL; END IF;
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
  layout := nullif(identity ->> 'trackConfig', '');
  BEGIN
    track := (identity ->> 'trackId')::numeric;
  EXCEPTION WHEN others THEN
    RETURN NULL;
  END;
  IF car IS NULL OR char_length(car) > 120 THEN RETURN NULL; END IF;
  IF track IS NULL OR track < 0 OR track <> floor(track) THEN RETURN NULL; END IF;
  IF char_length(layout) > 120 THEN RETURN NULL; END IF;

  driver := lap.current_driver_name;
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
EXCEPTION WHEN data_exception THEN RETURN NULL;
END
$function$;

CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_record(p_job uuid,p_lease uuid,p_data jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $fn$
DECLARE s jsonb;
BEGIN
 s:=pitwall_learning.fuel_worker_source(p_job,p_lease);
 IF s IS NULL OR s->>'superseded' IS DISTINCT FROM 'false'
   OR s->>'route' IS DISTINCT FROM 'v2' OR p_data->>'sessionType' IS DISTINCT FROM 'Race'
   OR jsonb_typeof(p_data->'startedAt') IS DISTINCT FROM 'number'
   OR jsonb_typeof(p_data->'endedAt') IS DISTINCT FROM 'number'
   OR p_data->'scope' IS DISTINCT FROM jsonb_build_object(
       'driver',s#>'{payload,observation,fuelQuality,driverId}', 'car',s#>'{payload,observation,context,carId}',
       'track',s#>'{payload,observation,context,trackId}', 'layout',s#>'{payload,observation,context,trackConfig}')
   OR jsonb_typeof(p_data) IS DISTINCT FROM 'object' OR pg_column_size(p_data)>4096
   OR p_data - ARRAY['revision','owner','device','policyVersion','knownAt','sessionType','context',
      'scope','session','startedAt','endedAt','lap','usedLitres'] <> '{}'::jsonb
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
EXCEPTION WHEN data_exception THEN RETURN false;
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
  IF s IS NULL OR p_data->>'sessionType' IS DISTINCT FROM 'Race' OR s ->> 'superseded' IS DISTINCT FROM 'false' THEN
    RETURN false;
  END IF;

  -- Shape first, so a malformed observation can never reach a cast.
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' OR pg_column_size(p_data) > 4096 THEN
    RETURN false;
  END IF;
  IF p_data - ARRAY['revision','owner','device','policyVersion','knownAt','sessionType','context',
      'scope','session','startedAt','endedAt','lap','usedLitres'] <> '{}'::jsonb
     OR jsonb_typeof(p_data -> 'lap') IS DISTINCT FROM 'number'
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
  IF p_data->'scope' IS DISTINCT FROM jsonb_build_object(
       'driver',s->'driver','car',s->'car','track',s->'track','layout',s->'layout')
     OR p_data #>> '{scope,driver}' IS DISTINCT FROM s ->> 'driver'
     OR p_data #>> '{scope,car}' IS DISTINCT FROM s ->> 'car'
     OR p_data #>> '{scope,layout}' IS DISTINCT FROM s ->> 'layout'
     OR (p_data #>> '{scope,track}')::numeric IS DISTINCT FROM (s ->> 'track')::numeric THEN
    RETURN false;
  END IF;

  UPDATE pitwall_learning.fuel_visibility
     SET qualified_data = p_data
   WHERE source_revision_id = (s ->> 'id')::uuid
     AND qualified_data IS NULL;

  RETURN EXISTS (SELECT 1 FROM pitwall_learning.fuel_visibility
    WHERE source_revision_id=(s->>'id')::uuid AND qualified_data=p_data);
EXCEPTION WHEN data_exception THEN RETURN false;
END
$fn$;

COMMIT;
