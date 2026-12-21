-- Require fuel evidence independently of missing temperature/load.
-- Stop workers first. Prospective only; existing shadow facts and grants are untouched.
BEGIN;
SET LOCAL ROLE supabase_admin;
SET LOCAL lock_timeout='2s';
CREATE OR REPLACE VIEW pitwall_learning.line_current AS
 SELECT r.id revision,r.owner_user_id owner_id,d.id device,l.started_at started,l.ended_at ended,
 l.observed_session_id observed,l.delivered_session_id transport,l.lap_number lap,
 jsonb_build_array(d.id,r.owner_user_id,a.policy_version,o#>>'{fuelQuality,driverId}',o#>>'{context,carId}',
  o#>'{context,trackId}',o#>>'{context,trackConfig}',b->>'sessionType')::text context_key,
 jsonb_build_array(o#>'{context,sessionUniqueId}',o#>'{context,sessionNumber}')::text session_key,
 boundary.since_at,
 (CASE WHEN o#>'{fuelQuality,refuel}'='false'::jsonb
   -- Require the fuel channel itself, even when the producer claims completeness.
   -- JSON numeric comparisons avoid casting untrusted text; CHECK also bounds counts.
   AND jsonb_typeof(l.coverage#>'{fuel,sampleCount}')='number'
   AND l.coverage#>'{fuel,sampleCount}' BETWEEN '10'::jsonb AND o#>'{interval,samples}'
   AND jsonb_typeof(l.coverage#>'{fuel,maxGapSeconds}')='number'
   AND l.coverage#>'{fuel,maxGapSeconds}' BETWEEN '0'::jsonb AND '1'::jsonb
   AND jsonb_typeof(l.coverage#>'{fuel,validDurationSeconds}')='number'
   AND l.coverage#>'{fuel,validDurationSeconds}' BETWEEN
       to_jsonb(0.98*extract(epoch FROM l.ended_at-l.started_at))
       AND to_jsonb(extract(epoch FROM l.ended_at-l.started_at)+1)
   -- LapAccumulator integrates only adjacent fuel pairs (at most N-1).
   -- ToDto rounds both maximum gap and summed duration to ms, ties away
   -- from zero: each gap < reported + 0.5 ms; sum >= duration - 0.5 ms.
   AND (l.coverage#>'{fuel,validDurationSeconds}')::numeric - 0.0005
       < ((l.coverage#>'{fuel,sampleCount}')::numeric - 1)
         * ((l.coverage#>'{fuel,maxGapSeconds}')::numeric + 0.0005)
   -- Reasons must describe exactly the absent non-fuel channels, without duplicates.
   AND ((l.complete IS TRUE AND coalesce(cardinality(l.invalid_reasons),0)=0
         AND l.coverage ?& ARRAY['temperature','load'])
     OR (l.complete IS FALSE AND cardinality(l.invalid_reasons)>0
         -- Incomplete producers can omit defects in a channel they did send.
         AND public.simhub_coverage_reasons(l.coverage,l.started_at,l.ended_at) <@ l.invalid_reasons
         AND l.invalid_reasons <@ ARRAY['coverage_missing:temperature','coverage_missing:load']::text[]
         AND (NOT (l.coverage ? 'temperature')) = ('coverage_missing:temperature'=ANY(l.invalid_reasons))
         AND (NOT (l.coverage ? 'load')) = ('coverage_missing:load'=ANY(l.invalid_reasons))
         AND cardinality(l.invalid_reasons)=2-(l.coverage ? 'temperature')::int-(l.coverage ? 'load')::int))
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
COMMIT;
