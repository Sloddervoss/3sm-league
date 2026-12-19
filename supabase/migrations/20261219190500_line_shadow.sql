-- Private, prospective shadow only. Stop workers; apply after 184500/184600.
BEGIN;
SET LOCAL ROLE supabase_admin;
SET LOCAL lock_timeout='2s';
CREATE TABLE pitwall_learning.line_shadow (
 revision uuid PRIMARY KEY REFERENCES pitwall_learning.source_revisions(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES pitwall_learning.account_policy(owner_user_id) ON DELETE CASCADE,
 device uuid NOT NULL REFERENCES public.simhub_devices(id) ON DELETE CASCADE,
 context_key text NOT NULL, session_key text NOT NULL, lap integer NOT NULL,
 observed text NOT NULL, transport text NOT NULL, started timestamptz NOT NULL,
 fact jsonb NOT NULL, sealed_at timestamptz, confirmed_at timestamptz, closed_at timestamptz,
 frozen jsonb, pace jsonb, attempt jsonb, report jsonb,
 pins uuid[] NOT NULL DEFAULT '{}', score_pins uuid[] NOT NULL DEFAULT '{}', report_pins uuid[] NOT NULL DEFAULT '{}',
 UNIQUE(context_key,session_key,lap)
);
CREATE INDEX line_owner ON pitwall_learning.line_shadow(owner_id,started);
CREATE INDEX line_device ON pitwall_learning.line_shadow(device,observed,transport) WHERE closed_at IS NULL;
ALTER TABLE pitwall_learning.line_shadow ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pitwall_learning.line_shadow FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;

-- A disable/re-enable between polls cannot resurrect a previously sealed model.
-- Keep a separate high-water mark even when no shadow exists yet (queued jobs).
CREATE TABLE pitwall_learning.line_cutoff (
 owner_id uuid UNIQUE REFERENCES pitwall_learning.account_policy(owner_user_id) ON DELETE CASCADE,
 device uuid UNIQUE REFERENCES public.simhub_devices(id) ON DELETE CASCADE,
 since_at timestamptz NOT NULL,
 CHECK (num_nonnulls(owner_id,device)=1)
);
ALTER TABLE pitwall_learning.line_cutoff ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pitwall_learning.line_cutoff FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;

-- No per-frame trigger. Only actual permission, retention or binding changes.
CREATE FUNCTION pitwall_learning.line_withdraw() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $$
BEGIN
 IF TG_RELID='pitwall_learning.account_policy'::regclass THEN
  INSERT INTO line_cutoff(owner_id,since_at) VALUES(NEW.owner_user_id,greatest(clock_timestamp(),OLD.updated_at,NEW.updated_at))
   ON CONFLICT(owner_id) DO UPDATE SET since_at=greatest(line_cutoff.since_at,excluded.since_at);
  DELETE FROM line_shadow WHERE owner_id=OLD.owner_user_id;
 ELSE
  INSERT INTO line_cutoff(device,since_at) VALUES(NEW.id,greatest(clock_timestamp(),OLD.paired_at,NEW.paired_at))
   ON CONFLICT(device) DO UPDATE SET since_at=greatest(line_cutoff.since_at,excluded.since_at);
  DELETE FROM line_shadow WHERE device=OLD.id;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pitwall_learning.line_withdraw() FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;
CREATE TRIGGER line_policy_withdraw AFTER UPDATE ON pitwall_learning.account_policy FOR EACH ROW
 WHEN (OLD.policy_version<>NEW.policy_version OR OLD.owner_user_id<>NEW.owner_user_id OR OLD.capture_enabled<>NEW.capture_enabled
  OR OLD.personal_fit_enabled<>NEW.personal_fit_enabled OR NEW.retention_source_days<OLD.retention_source_days
  OR NEW.retention_forecast_days<OLD.retention_forecast_days)
 EXECUTE FUNCTION pitwall_learning.line_withdraw();
CREATE TRIGGER line_device_withdraw AFTER UPDATE OF owner_user_id,revoked_at,paired_at ON public.simhub_devices FOR EACH ROW
 WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id OR OLD.paired_at IS DISTINCT FROM NEW.paired_at
  OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at)
 EXECUTE FUNCTION pitwall_learning.line_withdraw();

-- Do not infer consent from sharing, latest driver names, or the legacy route.
-- Even historical inputs must still match the exact current source and policy.
CREATE VIEW pitwall_learning.line_current AS
 SELECT r.id revision,r.owner_user_id owner_id,d.id device,l.started_at started,l.ended_at ended,
 l.observed_session_id observed,l.delivered_session_id transport,l.lap_number lap,
 jsonb_build_array(d.id,r.owner_user_id,a.policy_version,o#>>'{fuelQuality,driverId}',o#>>'{context,carId}',
  o#>'{context,trackId}',o#>>'{context,trackConfig}',b->>'sessionType')::text context_key,
 jsonb_build_array(o#>'{context,sessionUniqueId}',o#>'{context,sessionNumber}')::text session_key,
 boundary.since_at,
 (CASE WHEN l.complete AND o#>'{fuelQuality,refuel}'='false'::jsonb AND coalesce(cardinality(l.invalid_reasons),0)=0
   THEN b ELSE b-ARRAY['startMl','endMl'] END) || jsonb_build_object(
 'revision',r.id,'owner',r.owner_user_id,'device',d.id,'policyVersion',a.policy_version,
 'scope',jsonb_build_object('driver',o#>>'{fuelQuality,driverId}','car',o#>>'{context,carId}',
 'track',o#>'{context,trackId}','layout',o#>>'{context,trackConfig}'),
 'lap',l.lap_number,'segment',jsonb_build_array(l.observed_session_id,l.delivered_session_id,l.segment_id)::text,
 -- LineMeasurement bounds wall time independently of the interpolated sim gap.
 'startedUs',(extract(epoch FROM l.started_at)*1000000)::bigint,
 'endedUs',(extract(epoch FROM l.ended_at)*1000000)::bigint,
 'startedAt',floor(extract(epoch FROM l.started_at)*1000)-250,
 'endedAt',floor(extract(epoch FROM l.ended_at)*1000)-250) base
 FROM pitwall_learning.source_revisions r
 JOIN public.simhub_lap_summaries l ON l.device_id=r.device_id AND l.summary_uid=r.source_uid
 JOIN public.simhub_devices d ON d.id::text=l.device_id AND d.owner_user_id=r.owner_user_id
 JOIN auth.users u ON u.id=d.owner_user_id
 JOIN pitwall_learning.account_policy a ON a.owner_user_id=u.id AND a.policy_version=r.account_policy_version
 JOIN pitwall_learning.runtime_settings rs ON rs.id=1
 LEFT JOIN pitwall_learning.line_cutoff ac ON ac.owner_id=a.owner_user_id
 LEFT JOIN pitwall_learning.line_cutoff dc ON dc.device=d.id
 CROSS JOIN LATERAL (SELECT greatest(a.created_at,a.updated_at,d.paired_at,rs.fuel_collection_started_at,ac.since_at,dc.since_at,
  statement_timestamp()-make_interval(days=>least(a.retention_source_days,a.retention_forecast_days))) since_at) boundary
 CROSS JOIN LATERAL (SELECT l.observation o,l.observation->'lineV1' b) e
 WHERE r.source_kind='lap_summary' AND r.owner_basis='device_owner_at_receipt'
 AND rs.capture_enabled AND rs.observation_enabled AND rs.fuel_collection_started_at IS NOT NULL
 AND a.capture_enabled AND a.personal_fit_enabled AND a.policy_version IN (1,2)
 AND d.revoked_at IS NULL AND d.device_status IN ('active_binding','active_unbound','inactive','active','bound')
 AND l.started_at-interval '251 milliseconds'>boundary.since_at
 AND l.started_at>d.paired_at AND l.record_revision=r.record_revision AND l.content_hash=r.content_hash
 AND l.received_at=r.source_received_at AND r.content_hash=public.simhub_lap_row_hash_v2(l)
 AND r.payload->'observation'=jsonb_strip_nulls(o) AND public.simhub_observation_v1_valid(o) AND o ? 'lineV1'
 AND o#>>'{capture,deviceId}'=r.device_id AND o#>'{fuelQuality}' @> '{"pitRoad":false,"driverChanged":false,"resetOrTow":false}'
 AND o#>'{fuelQuality,refuel}' IS DISTINCT FROM 'true'::jsonb AND NOT (o ?| ARRAY['pitRoad','refuel'])
 AND o#>>'{driverNameContinuity,value}' IS DISTINCT FROM 'changed'
 AND nullif(trim(o#>>'{fuelQuality,driverId}'),'') IS NOT NULL AND nullif(trim(o#>>'{context,trackConfig}'),'') IS NOT NULL
 AND nullif(trim(o#>>'{context,carId}'),'') IS NOT NULL AND o#>'{context,trackId}'>'0'::jsonb
 AND (o#>>'{context,sessionUniqueId}') ~ '^[1-9][0-9]*$'
 AND l.observed_session_id ~ '^sim-(sub|event|uid)[1-9][0-9]{0,18}-s[0-9]{1,4}$'
 AND substring(l.observed_session_id from '-s([0-9]+)$')=o#>>'{context,sessionNumber}'
 AND (l.observed_session_id NOT LIKE 'sim-uid%' OR l.observed_session_id='sim-uid'||(o#>>'{context,sessionUniqueId}')||'-s'||(o#>>'{context,sessionNumber}'))
 AND l.transport_session_id=l.delivered_session_id AND nullif(trim(l.segment_id),'') IS NOT NULL
 AND l.lap_number>=1 AND l.ended_at>l.started_at AND l.ended_at<=l.received_at AND l.received_at<=l.ended_at+interval '5 minutes'
 AND abs(extract(epoch FROM l.ended_at-l.started_at)*1000-((b->>'endMs')::integer-(b->>'startMs')::integer))<=1000
 AND (o#>>'{interval,samples}')::numeric>=2 AND (o#>>'{interval,maxGapSeconds}')::numeric BETWEEN 0 AND 1
 AND (o#>>'{interval,edgeBeforeSeconds}')::numeric BETWEEN 0 AND 1 AND (o#>>'{interval,edgeAfterSeconds}')::numeric BETWEEN 0 AND 1
 AND (o#>>'{interval,unknownSeconds}')::numeric BETWEEN 0 AND 1
 AND l.pit_lap IS NOT TRUE AND l.driver_changed IS NOT TRUE AND coalesce(l.fuel_added_litres_observed,0)=0
 AND NOT EXISTS (SELECT FROM unnest(l.invalid_reasons) reason WHERE reason !~ '^coverage_(missing|samples|gap|duration):(temperature|fuel|load)$')
 AND NOT (r.quality_reasons && ARRAY['late_delivery','clock_skew','source_hash_revision_conflict','stale_revision_delivered_late'])
 AND NOT EXISTS (SELECT FROM pitwall_learning.source_revisions x WHERE x.source_kind=r.source_kind AND x.device_id=r.device_id
  AND x.source_uid=r.source_uid AND x.record_revision>=r.record_revision AND x.id<>r.id)
 AND NOT EXISTS (SELECT FROM public.simhub_lap_summaries x WHERE x.device_id=r.device_id AND
   (x.supersedes_summary_uid=r.source_uid OR (x.summary_uid<>r.source_uid AND x.lap_number=l.lap_number
    AND (x.observed_session_id=l.observed_session_id OR (x.observation#>'{context,sessionUniqueId}'=o#>'{context,sessionUniqueId}'
     AND x.observation#>'{context,sessionNumber}'=o#>'{context,sessionNumber}')))));
REVOKE ALL ON pitwall_learning.line_current FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;

-- A wait is not admission. The immutable revision pins owner, device, policy,
-- observed session and identity through line_current. Pin delivery separately.
CREATE TABLE pitwall_learning.line_wait (
 revision uuid PRIMARY KEY REFERENCES pitwall_learning.source_revisions(id) ON DELETE CASCADE,
 seq bigint NOT NULL, received timestamptz NOT NULL, captured timestamptz NOT NULL,
 connector text NOT NULL, connector_id text NOT NULL, transport text NOT NULL,
 expires timestamptz NOT NULL DEFAULT clock_timestamp()+interval '60 seconds'
);
ALTER TABLE pitwall_learning.line_wait ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pitwall_learning.line_wait FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;

-- Share all identity, intent, causality and future-clock checks. Only the two
-- lower age bounds may distinguish a temporary wait from an admitted frame.
CREATE FUNCTION pitwall_learning.line_match(f pitwall_learning.line_shadow)
RETURNS TABLE(frame jsonb,seq bigint,received timestamptz,captured timestamptz,connector text,connector_id text,fresh boolean)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT t.v3_normalized,t.sequence::bigint,t.received_at,t.captured_at,t.connector_version::text,t.connector_id::text,
   t.received_at>=statement_timestamp()-interval '30 seconds' AND t.captured_at>=t.received_at-interval '10 seconds'
 FROM public.simhub_telemetry_latest t
 WHERE t.device_id=f.device AND t.owner_user_id=f.owner_id AND t.session_id=f.transport
 AND t.received_at<=clock_timestamp() AND t.captured_at<=t.received_at+interval '1 second'
 AND extract(epoch FROM t.captured_at)*1000000 >= (f.fact->>'endedUs')::bigint
 AND t.received_at>f.started
 AND t.v3_normalized->>'transportSessionId'=f.transport AND t.v3_normalized#>>'{session,observedSessionId}'=f.observed
 AND t.v3_normalized#>>'{session,sessionType}'=f.fact->>'sessionType'
 AND t.v3_normalized->'observationPolicyRequested'='true'::jsonb
 AND t.v3_normalized#>>'{source,connectorVersion}'=t.connector_version
 AND pitwall_learning.connector_supports_fuel_learning(t.connector_version)
 AND t.v3_normalized#>>'{identity,currentDriverId}'=f.fact#>>'{scope,driver}'
 AND t.v3_normalized#>>'{identity,carId}'=f.fact#>>'{scope,car}'
 AND t.v3_normalized#>'{identity,trackId}'=f.fact#>'{scope,track}'
 AND t.v3_normalized#>>'{identity,trackConfig}'=f.fact#>>'{scope,layout}'
$$;
REVOKE ALL ON FUNCTION pitwall_learning.line_match(pitwall_learning.line_shadow)
 FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;

CREATE FUNCTION pitwall_learning.line_frame(f pitwall_learning.line_shadow) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT frame FROM pitwall_learning.line_match(f) WHERE fresh
$$;

-- NULL exclusively means 'not lineV1'. Both lease checks and the entire
-- authorised window are repeated by line_store before sealing.
CREATE FUNCTION pitwall_learning.line_source(p_job uuid,p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $$
DECLARE rid uuid; is_line boolean; v line_current%ROWTYPE; f line_shadow%ROWTYPE;
 m record; pin line_wait%ROWTYPE; can_retry boolean;
 deny constant jsonb:='{"blocked":true}'; rows_json jsonb; origin bigint; at_ms bigint;
BEGIN
 IF NOT fuel_worker_allowed() THEN RETURN deny; END IF;
 SELECT r.id,r.payload->'observation' ? 'lineV1',j.attempts<j.max_attempts INTO rid,is_line,can_retry
 FROM jobs j JOIN source_revisions r ON r.id=j.source_revision_id
 WHERE j.id=p_job AND j.kind='source_validate' AND j.status='leased' AND j.lease_token=p_lease AND j.lease_expires_at>clock_timestamp() FOR UPDATE OF j;
 IF NOT FOUND THEN RETURN deny; END IF;
 IF is_line IS NOT TRUE THEN RETURN NULL; END IF;
 IF NOT EXISTS(SELECT FROM runtime_settings WHERE id=1 AND shadow_enabled) THEN RETURN deny; END IF;
 -- Serialize admission with withdrawal. Re-read the cutoff after taking locks.
 PERFORM 1 FROM source_revisions r JOIN account_policy a ON a.owner_user_id=r.owner_user_id
  JOIN public.simhub_devices d ON d.id::text=r.device_id WHERE r.id=rid FOR SHARE OF a,d;
 SELECT * INTO v FROM line_current WHERE revision=rid;
 IF NOT FOUND OR v.ended>clock_timestamp() THEN RETURN deny; END IF;
 SELECT min((fact->>'sessionStartedAt')::bigint) INTO origin FROM line_shadow WHERE device=v.device AND session_key=v.session_key;
 IF EXISTS(SELECT FROM line_shadow WHERE device=v.device AND session_key=v.session_key
     AND (closed_at IS NOT NULL OR observed<>v.observed OR fact->>'sessionType'<>v.base->>'sessionType')) THEN RETURN deny; END IF;
 at_ms:=ceil(extract(epoch FROM clock_timestamp())*1000);
 f.revision:=rid; f.device:=v.device; f.owner_id:=v.owner_id; f.transport:=v.transport; f.observed:=v.observed; f.started:=v.started;
 f.fact:=v.base;
 IF EXISTS(SELECT FROM line_shadow WHERE revision=rid AND sealed_at IS NOT NULL) THEN RETURN deny; END IF;
 SELECT * INTO pin FROM line_wait WHERE revision=rid;
 IF FOUND THEN
  -- Keep the exact replacement stable through line_store's second read.
  PERFORM 1 FROM public.simhub_telemetry_latest WHERE device_id=v.device FOR SHARE;
 END IF;
 SELECT * INTO m FROM line_match(f);
 IF NOT FOUND THEN RETURN deny; END IF;
 IF pin.revision IS NOT NULL THEN
  -- No unseen intervening frame (including an opt-out), no retimestamping.
  IF pin.connector IS DISTINCT FROM m.connector OR pin.transport IS DISTINCT FROM v.transport
    OR pin.connector_id IS DISTINCT FROM m.connector_id
    OR m.seq IS NULL OR pin.expires<=clock_timestamp()
    OR m.frame#>'{timing,completedLaps}' IS DISTINCT FROM to_jsonb(v.lap)
    OR m.frame#>>'{session,sessionState}' IS DISTINCT FROM 'racing' THEN RETURN deny; END IF;
  IF m.fresh THEN
   IF m.seq::numeric<>pin.seq::numeric+1 OR m.received<=pin.received OR m.captured<=pin.captured THEN RETURN deny; END IF;
  ELSIF (m.seq,m.received,m.captured) IS DISTINCT FROM (pin.seq,pin.received,pin.captured) THEN RETURN deny;
  END IF;
 END IF;
 IF NOT m.fresh THEN
  IF NOT can_retry OR m.seq IS NULL OR m.seq<0 OR v.ended<clock_timestamp()-interval '5 minutes'
    OR nullif(btrim(m.connector_id),'') IS NULL
    OR m.frame#>'{timing,completedLaps}' IS DISTINCT FROM to_jsonb(v.lap)
    OR m.frame#>>'{session,sessionState}' IS DISTINCT FROM 'racing' THEN RETURN deny; END IF;
  INSERT INTO line_wait(revision,seq,received,captured,connector,connector_id,transport)
   VALUES(rid,m.seq,m.received,m.captured,m.connector,m.connector_id,v.transport)
   ON CONFLICT DO NOTHING;
  RETURN '{"blocked":true,"retry":"stale_frame"}'::jsonb;
 END IF;
 -- An exact newer revision can arrive before maintenance removes its
 -- superseded predecessor. Never replace a still-current or sealed forecast.
 DELETE FROM line_shadow old WHERE old.context_key=v.context_key AND old.session_key=v.session_key AND old.lap BETWEEN v.lap-19 AND v.lap
  AND old.revision<>rid AND NOT EXISTS(SELECT FROM line_current c WHERE c.revision=old.revision);
 -- Stage facts, not decisions. A claim can start with the newest lap and
 -- earlier validation jobs may be in a different lease. Match all frame
 -- keys and both time bounds; only this lease may seal its own revision.
 WITH available AS MATERIALIZED (
   SELECT c.*,least(origin,min((c.base->>'startedAt')::bigint) OVER ()) AS first_ms
   FROM line_current c JOIN jobs j ON j.source_revision_id=c.revision
   WHERE j.kind='source_validate' AND j.status IN ('pending','leased')
     AND (c.revision=rid OR NOT EXISTS(SELECT FROM line_wait w WHERE w.revision=c.revision))
     AND c.device=v.device AND c.context_key=v.context_key AND c.session_key=v.session_key
     AND c.observed=v.observed AND c.transport=v.transport AND c.lap<=v.lap
     AND c.started<=v.started AND c.ended<=v.ended
 )
 INSERT INTO line_shadow(revision,owner_id,device,context_key,session_key,lap,observed,transport,started,fact)
 SELECT revision,owner_id,device,context_key,session_key,lap,observed,transport,started,
   base||jsonb_build_object('knownAt',at_ms,'sessionStartedAt',first_ms,'context',context_key,'session',session_key)
 FROM available WHERE lap>v.lap-20 ORDER BY lap ON CONFLICT DO NOTHING;
 IF NOT EXISTS(SELECT FROM line_shadow WHERE revision=rid AND sealed_at IS NULL) THEN RETURN deny; END IF;
 -- A genuinely late materialization can move the observed start earlier.
 -- Never rewrite frozen forecasts, their timestamps, pace or input pins.
 SELECT min((fact->>'sessionStartedAt')::bigint) INTO origin FROM line_shadow WHERE device=v.device AND session_key=v.session_key;
 UPDATE line_shadow SET fact=jsonb_set(fact,'{sessionStartedAt}',to_jsonb(origin))
 WHERE device=v.device AND session_key=v.session_key AND (fact->>'sessionStartedAt')::bigint>origin;
 WITH live AS MATERIALIZED (
   SELECT s.* FROM line_shadow s JOIN line_current c ON c.revision=s.revision AND c.context_key=s.context_key
   WHERE s.context_key=v.context_key AND (s.sealed_at IS NOT NULL OR
     (s.session_key=v.session_key AND s.observed=v.observed AND s.transport=v.transport
      AND s.lap BETWEEN v.lap-19 AND v.lap AND s.started<=v.started AND c.ended<=v.ended))
   ORDER BY s.started DESC,s.revision LIMIT 2501
 ), ids AS (SELECT array_agg(revision) active FROM live)
 SELECT jsonb_agg(fact || jsonb_strip_nulls(jsonb_build_object(
  'closedAt',ceil(extract(epoch FROM closed_at)*1000),'confirmedAt',ceil(extract(epoch FROM confirmed_at)*1000),
  'frozen',CASE WHEN pins <@ active AND confirmed_at IS NOT NULL THEN frozen END,
  'attempt',CASE WHEN score_pins <@ active THEN attempt END)) ORDER BY started,revision) INTO rows_json FROM live CROSS JOIN ids;
 IF rows_json IS NULL OR jsonb_array_length(rows_json)>2500 THEN RETURN deny; END IF;
 RETURN jsonb_build_object('source',rid,'token',md5(rows_json::text),'laps',rows_json,
   'since',ceil(extract(epoch FROM v.since_at)*1000),'asOf',ceil(extract(epoch FROM clock_timestamp())*1000));
END $$;

-- Same physical crossing, including the sim bracket and exact UTC sample.
CREATE FUNCTION pitwall_learning.line_adjacent(a jsonb,b jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT a->'segment'=b->'segment' AND a->'endMs'=b->'startMs' AND a->'endGapMs'=b->'startGapMs'
    AND a->'endedUs'=b->'startedUs' AND a->'endedAt'=b->'startedAt'
$$;
CREATE FUNCTION pitwall_learning.line_timely(h pitwall_learning.line_shadow,m pitwall_learning.line_shadow,t pitwall_learning.line_shadow)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT pitwall_learning.line_adjacent(h.fact,m.fact) AND pitwall_learning.line_adjacent(m.fact,t.fact)
   AND h.fact->'endMl'=m.fact->'startMl' AND m.fact->'endMl'=t.fact->'startMl'
   AND h.sealed_at<=h.confirmed_at AND ceil(extract(epoch FROM h.confirmed_at)*1000)<(m.fact->>'knownAt')::bigint
   AND ceil(extract(epoch FROM h.confirmed_at)*1000)+1 < least((m.fact->>'endedAt')::bigint,(t.fact->>'startedAt')::bigint)
$$;
REVOKE ALL ON FUNCTION pitwall_learning.line_adjacent(jsonb,jsonb),
 pitwall_learning.line_timely(pitwall_learning.line_shadow,pitwall_learning.line_shadow,pitwall_learning.line_shadow)
 FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;

CREATE FUNCTION pitwall_learning.line_store(p_job uuid,p_lease uuid,p_token text,p_result jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $$
DECLARE w jsonb; f line_shadow%ROWTYPE; frame jsonb; model jsonb:=p_result->'frozen'; score jsonb:=p_result->'attempt';
 fc jsonb:=model#>'{features,forecast}'; pace_data jsonb:=p_result->'pace'; issued timestamptz; prev line_shadow%ROWTYPE;
 inputs uuid[]; scores uuid[]:='{}'; active uuid[]; marker bigint;
BEGIN
 IF NOT fuel_worker_allowed() OR p_token IS NULL OR jsonb_typeof(p_result) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 PERFORM 1 FROM jobs WHERE id=p_job AND status='leased' AND lease_token=p_lease AND lease_expires_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 w:=line_source(p_job,p_lease);
 IF w->>'token' IS DISTINCT FROM p_token THEN RETURN false; END IF;
 SELECT * INTO STRICT f FROM line_shadow WHERE revision=(w->>'source')::uuid FOR UPDATE;
 frame:=line_frame(f);
 IF frame IS NULL OR f.sealed_at IS NOT NULL THEN RETURN false; END IF;
 SELECT array_agg((q->>'revision')::uuid) INTO active FROM jsonb_array_elements(w->'laps') q;
 SELECT * INTO prev FROM line_shadow WHERE context_key=f.context_key AND session_key=f.session_key AND lap=f.lap-2;
 IF score IS NOT NULL THEN
  IF prev.confirmed_at IS NULL OR score->>'id' IS DISTINCT FROM prev.revision::text OR NOT (prev.pins <@ active) THEN RETURN false; END IF;
  scores:=prev.pins||ARRAY[f.revision,prev.revision];
  IF score->>'status'='paired' THEN
   IF prev.frozen->>'status' IS DISTINCT FROM 'issued' OR score->>'revision' IS DISTINCT FROM f.revision::text
    OR score->'prediction' IS DISTINCT FROM prev.frozen->'prediction' OR score->'baseline' IS DISTINCT FROM prev.frozen#>'{features,baseline}'
    OR NOT EXISTS (SELECT FROM line_shadow m WHERE m.context_key=f.context_key AND m.session_key=f.session_key
      AND m.lap=f.lap-1 AND line_timely(prev,m,f)) THEN RETURN false; END IF;
   scores:=scores||ARRAY(SELECT revision FROM line_shadow WHERE context_key=f.context_key AND session_key=f.session_key AND lap=f.lap-1);
  END IF;
 END IF;
 -- A stale/batched job can label an existing issue, never issue retrospectively.
 IF EXISTS(SELECT FROM line_wait WHERE revision=f.revision)
    OR frame#>'{timing,completedLaps}' IS DISTINCT FROM to_jsonb(f.lap)
    OR (f.fact->>'endedAt')::bigint < extract(epoch FROM clock_timestamp()-interval '5 minutes')*1000
    OR EXISTS(SELECT FROM public.simhub_lap_summaries l WHERE l.device_id=f.device::text
      AND l.observed_session_id=f.observed AND l.lap_number>f.lap)
    OR EXISTS(SELECT FROM line_shadow
    WHERE device=f.device AND session_key=f.session_key AND lap>f.lap) THEN model:=NULL; pace_data:=NULL; fc:=NULL; END IF;
 IF f.fact->>'sessionType'<>'Race' OR frame#>>'{session,sessionState}' IS DISTINCT FROM 'racing' OR NOT (f.fact ? 'startMl') THEN
  model:=NULL; fc:=NULL;
 END IF;
 issued:=clock_timestamp(); marker:=ceil(extract(epoch FROM issued)*1000);
 -- Check both ordered feature windows against sealed facts, not worker-supplied
 -- times. A pace window does not need tank measurements.
 IF EXISTS (
   SELECT FROM (VALUES (pace_data->'revisions'),(model#>'{features,revisions}')) windows(ids)
   CROSS JOIN LATERAL jsonb_array_elements_text(ids) WITH ORDINALITY AS item(id,pos)
   LEFT JOIN line_shadow a ON a.revision=item.id::uuid
   LEFT JOIN line_shadow b ON b.revision=(ids->>item.pos::int)::uuid
   WHERE a.context_key IS DISTINCT FROM f.context_key OR a.session_key IS DISTINCT FROM f.session_key
    OR a.lap IS DISTINCT FROM f.lap-jsonb_array_length(ids)+item.pos
    OR (item.pos<jsonb_array_length(ids) AND line_adjacent(a.fact,b.fact) IS NOT TRUE)
 ) THEN RETURN false; END IF;
 IF fc IS NOT NULL THEN
  IF fc->>'id' IS DISTINCT FROM f.revision::text OR fc->>'session' IS DISTINCT FROM f.session_key
    OR fc->>'context' IS DISTINCT FROM f.context_key OR fc->'targetLap' IS DISTINCT FROM to_jsonb(f.lap+2)
    OR model#>>'{features,regime}' IS DISTINCT FROM f.fact->>'regime' THEN RETURN false; END IF;
  model:=jsonb_set(model,'{features,forecast,knownAt}',to_jsonb(marker));
 END IF;
 IF model->>'status'='issued' THEN
  IF fc IS NULL OR coalesce(jsonb_array_length(model#>'{model,revisions}'),0)=0
   OR coalesce(jsonb_array_length(model#>'{model,exampleIds}'),0) NOT BETWEEN 100 AND 1000 THEN RETURN false; END IF;
  -- The generic replay manifest pins feature and target revisions. Pin the
  -- additional intervening lap used by this stricter worker as well.
  SELECT array_agg(mid.revision) INTO inputs FROM jsonb_array_elements_text(model#>'{model,exampleIds}') id
   JOIN line_shadow h ON h.revision=id::uuid AND h.session_key<>f.session_key AND h.confirmed_at IS NOT NULL
   JOIN line_shadow mid ON mid.context_key=h.context_key AND mid.session_key=h.session_key AND mid.lap=h.lap+1
   JOIN line_shadow target ON target.context_key=h.context_key AND target.session_key=h.session_key AND target.lap=h.lap+2
   WHERE h.frozen ? 'features' AND h.closed_at IS NOT NULL AND h.pins <@ active AND h.revision=ANY(active)
    AND target.revision=ANY(active) AND line_timely(h,mid,target);
  IF cardinality(inputs) IS DISTINCT FROM jsonb_array_length(model#>'{model,exampleIds}') THEN RETURN false; END IF;
 END IF;
 SELECT array_agg(DISTINCT id) INTO inputs FROM (
  SELECT f.revision id UNION ALL SELECT unnest(inputs) UNION ALL SELECT jsonb_array_elements_text(model#>'{features,revisions}')::uuid
  UNION ALL SELECT jsonb_array_elements_text(model#>'{model,revisions}')::uuid
  UNION ALL SELECT jsonb_array_elements_text(pace_data->'revisions')::uuid
 ) p;
 IF NOT (inputs <@ active AND scores <@ active) THEN RETURN false; END IF;
 IF EXISTS(SELECT FROM line_shadow h WHERE h.revision=ANY(inputs) AND (h.fact->>'regime'<>f.fact->>'regime' OR
    (h.session_key<>f.session_key AND (h.closed_at IS NULL OR ceil(extract(epoch FROM h.closed_at)*1000)>=(f.fact->>'sessionStartedAt')::bigint)))) THEN RETURN false; END IF;
 UPDATE line_shadow SET report=NULL,report_pins='{}' WHERE context_key=f.context_key AND report IS NOT NULL;
 UPDATE line_shadow SET sealed_at=issued, frozen=model,pace=pace_data,attempt=score,pins=inputs,score_pins=scores,
   report=p_result->'summary',report_pins=CASE WHEN p_result ? 'summary' THEN active ELSE '{}' END
 WHERE revision=f.revision AND sealed_at IS NULL;
 RETURN FOUND;
END $$;

CREATE FUNCTION pitwall_learning.line_maintain() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pitwall_learning,pg_temp AS $$
BEGIN
 IF session_user NOT IN ('pitwall_learning_worker','supabase_admin','postgres') THEN RAISE insufficient_privilege; END IF;
 -- Never forget a boundary while its job can still be claimed, even on expiry.
 DELETE FROM line_wait WHERE revision IN (SELECT w.revision FROM line_wait w WHERE NOT EXISTS
   (SELECT FROM jobs j WHERE j.source_revision_id=w.revision AND j.kind='source_validate' AND j.status IN ('pending','leased')) LIMIT 1000);
 DELETE FROM line_shadow WHERE revision IN (SELECT s.revision FROM line_shadow s WHERE NOT EXISTS
   (SELECT FROM line_current v WHERE v.revision=s.revision AND v.context_key=s.context_key) LIMIT 1000);
 -- Retire derived data too, including a score or aggregate whose own source survived.
 UPDATE line_shadow s SET report=NULL,report_pins='{}' WHERE report IS NOT NULL AND EXISTS
  (SELECT FROM unnest(s.report_pins) id WHERE NOT EXISTS(SELECT FROM line_shadow x WHERE x.revision=id));
 WITH stale AS (SELECT s.revision FROM line_shadow s WHERE EXISTS (SELECT FROM unnest(s.pins||s.score_pins) id
    WHERE NOT EXISTS(SELECT FROM line_shadow x WHERE x.revision=id)) LIMIT 1000)
 UPDATE line_shadow s SET frozen=NULL,pace=NULL,attempt=NULL,report=NULL,pins='{}',score_pins='{}',report_pins='{}'
 FROM stale WHERE s.revision=stale.revision;
 IF NOT fuel_worker_allowed() OR NOT EXISTS(SELECT FROM runtime_settings WHERE id=1 AND shadow_enabled) THEN RETURN; END IF;
 -- New transaction observes the committed issue, while the car is still on N+1.
 UPDATE line_shadow s SET confirmed_at=clock_timestamp() WHERE sealed_at IS NOT NULL AND confirmed_at IS NULL
 AND closed_at IS NULL AND sealed_at>clock_timestamp()-interval '5 minutes'
 AND line_frame(s)#>'{timing,completedLaps}'=to_jsonb(lap);
 -- A real cool-down on the exact race is required, never a timeout, last lap or disconnect.
 WITH terminal AS MATERIALIZED (SELECT DISTINCT device,session_key,transport,observed FROM line_shadow s
   WHERE closed_at IS NULL AND fact->>'sessionType'='Race' AND sealed_at IS NOT NULL
   AND line_frame(s)#>>'{session,sessionState}'='cool_down')
 UPDATE line_shadow s SET closed_at=statement_timestamp() FROM terminal t
 WHERE s.device=t.device AND s.session_key=t.session_key AND s.observed=t.observed AND s.transport=t.transport AND s.closed_at IS NULL;
END $$;
REVOKE ALL ON FUNCTION pitwall_learning.line_frame(pitwall_learning.line_shadow),pitwall_learning.line_source(uuid,uuid),
 pitwall_learning.line_store(uuid,uuid,text,jsonb),pitwall_learning.line_maintain() FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;
GRANT EXECUTE ON FUNCTION pitwall_learning.line_source(uuid,uuid),pitwall_learning.line_store(uuid,uuid,text,jsonb),
 pitwall_learning.line_maintain() TO pitwall_learning_worker;
COMMIT;
