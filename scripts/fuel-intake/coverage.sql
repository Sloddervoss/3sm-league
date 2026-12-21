-- Run standalone via psql -X -qAt -v ON_ERROR_STOP=1. No parameters.
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';
-- Preserve the ingestion/worker time zone for the existing row hash.

WITH settings AS (
  SELECT fuel_collection_started_at FROM pitwall_learning.runtime_settings
  WHERE id=1 AND capture_enabled AND observation_enabled AND fuel_collection_started_at IS NOT NULL
), receipts AS MATERIALIZED (
  -- Materialized receipts only. Neither a public lap alone nor a pending job
  -- proves account consent at receipt. Never substitute a newer frame.
  SELECT r.id, r.owner_user_id AS owner, r.device_id, r.account_policy_version AS policy,
         l.lap_number, l.observation AS obs, l.complete, l.pit_lap, l.driver_changed,
         l.fuel_added_litres_observed AS added, l.coverage, l.fuel_start_litres AS first_l,
         l.fuel_end_litres AS last_l, r.payload ? 'fuel_delivery' AS witness,
         CASE WHEN l.observation IS NOT NULL THEN l.content_hash=public.simhub_lap_row_hash_v2(l)
           AND r.payload->'observation'=jsonb_strip_nulls(l.observation) END AS matches,
         CASE WHEN l.observation ? 'lineV1' THEN
           CASE l.observation#>>'{lineV1,sessionType}' WHEN 'Race' THEN 'line_race'
             WHEN 'Practice' THEN 'line_practice' WHEN 'Offline Testing' THEN 'line_offline'
             ELSE 'line_unknown' END
           WHEN l.observation->'version'='2'::jsonb THEN 'v2' ELSE 'other' END AS route
  FROM pitwall_learning.source_revisions r
  JOIN public.simhub_lap_summaries l ON l.device_id=r.device_id AND l.summary_uid=r.source_uid
    AND l.record_revision=r.record_revision AND l.content_hash=r.content_hash AND l.received_at=r.source_received_at
  JOIN public.simhub_devices d ON d.id::text=l.device_id AND d.owner_user_id=r.owner_user_id
  JOIN auth.users u ON u.id=d.owner_user_id
  JOIN pitwall_learning.account_policy a ON a.owner_user_id=u.id AND a.policy_version=r.account_policy_version
  CROSS JOIN settings rs
  LEFT JOIN pitwall_learning.line_cutoff ac ON ac.owner_id=a.owner_user_id
  LEFT JOIN pitwall_learning.line_cutoff dc ON dc.device=d.id
  WHERE r.source_kind='lap_summary' AND r.owner_basis='device_owner_at_receipt'
    AND a.capture_enabled AND a.personal_fit_enabled AND a.policy_version IN (1,2)
    AND d.paired_at IS NOT NULL AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>statement_timestamp())
    AND d.device_status IN ('active_binding','active_unbound','inactive','active','bound')
    AND l.started_at-interval '251 milliseconds'>greatest(a.created_at,a.updated_at,d.paired_at,
      rs.fuel_collection_started_at,ac.since_at,dc.since_at,
      statement_timestamp()-make_interval(days=>least(a.retention_source_days,a.retention_forecast_days)))
    AND l.started_at<l.ended_at AND l.ended_at<=l.received_at AND l.received_at<=statement_timestamp()
    AND NOT EXISTS (SELECT FROM pitwall_learning.source_revisions x WHERE x.source_kind=r.source_kind
      AND x.device_id=r.device_id AND x.source_uid=r.source_uid AND x.record_revision>=r.record_revision AND x.id<>r.id)
    AND NOT EXISTS (SELECT FROM public.simhub_lap_summaries x WHERE x.device_id=r.device_id AND
      (x.supersedes_summary_uid=r.source_uid OR (x.summary_uid<>r.source_uid AND x.lap_number=l.lap_number
       AND (x.observed_session_id=l.observed_session_id OR
         (x.observation#>'{context,sessionUniqueId}'=l.observation#>'{context,sessionUniqueId}'
          AND x.observation#>'{context,sessionNumber}'=l.observation#>'{context,sessionNumber}')))))
), eligible AS MATERIALIZED (
  SELECT c.* FROM receipts r JOIN pitwall_learning.line_current c ON c.revision=r.id
), current_pins AS MATERIALIZED (
  -- line_store also pins pace revisions without fuel. Revalidate every pin
  -- before maintenance, but never use a pace-only row as a fuel fact.
  SELECT c.base ?& ARRAY['startMl','endMl'] AS has_fuel,
         s AS row_data, s.revision, s.context_key, s.session_key, s.lap, s.pins,
         s.frozen, s.attempt, s.score_pins, s.confirmed_at, s.sealed_at, s.fact
  FROM eligible c
  JOIN pitwall_learning.line_shadow s ON s.revision=c.revision AND s.context_key=c.context_key
    AND s.session_key=c.session_key AND s.owner_id=c.owner_id AND s.device=c.device AND s.lap=c.lap
  WHERE (s.sealed_at IS NULL OR s.sealed_at<=statement_timestamp())
    AND s.fact @> c.base
), facts AS MATERIALIZED (
  SELECT * FROM current_pins WHERE has_fuel
), active AS (
  SELECT context_key, array_agg(revision) AS revisions,
         jsonb_agg(revision) FILTER (WHERE has_fuel AND sealed_at IS NOT NULL) AS fuel_revisions
  FROM current_pins GROUP BY context_key
), decisions AS (
  SELECT h.revision,
    CASE WHEN h.pins <@ a.revisions
         AND h.revision=ANY(h.pins)
         -- A stored fact may retain anchors since dropped by line_current.
         -- Pace eligibility cannot satisfy either frozen fuel dependency.
         AND (NOT (h.frozen ? 'features') OR
              h.frozen#>'{features,revisions}' <@ a.fuel_revisions)
         AND (NOT (h.frozen ? 'model') OR
              h.frozen#>'{model,revisions}' <@ a.fuel_revisions) THEN
      CASE WHEN h.frozen->>'status'='refused' THEN
        CASE h.frozen->>'reason' WHEN 'inputs-unavailable' THEN 'inputs_unavailable'
             WHEN 'no-fit' THEN 'no_fit' ELSE 'refused' END
        WHEN h.frozen->>'status'='issued' AND h.confirmed_at BETWEEN h.sealed_at AND statement_timestamp()
          AND h.frozen#>'{features,forecast,knownAt}'=to_jsonb(ceil(extract(epoch FROM h.sealed_at)*1000))
          AND h.frozen#>>'{features,forecast,session}'=h.session_key
          AND h.frozen#>>'{features,forecast,context}'=h.context_key
          AND h.frozen#>>'{features,forecast,id}'=h.revision::text
          AND h.frozen#>'{features,forecast,targetLap}'=to_jsonb(h.lap+2)
        THEN CASE WHEN t.attempt->>'status'='paired' AND t.attempt->>'id'=h.revision::text
          AND t.attempt->'targetLap'=to_jsonb(t.lap)
          AND t.attempt->>'revision'=t.revision::text AND t.attempt->'prediction'=h.frozen->'prediction'
          AND t.attempt->'baseline'=h.frozen#>'{features,baseline}'
          AND t.attempt->'actual'=to_jsonb(((t.fact->>'startMl')::numeric-(t.fact->>'endMl')::numeric)/1000)
          AND t.sealed_at>h.confirmed_at AND t.sealed_at<=statement_timestamp()
          AND pitwall_learning.line_timely(h.row_data,m.row_data,t.row_data)
          AND (h.pins||ARRAY[h.revision,m.revision,t.revision]) <@ t.score_pins
          AND t.score_pins <@ a.revisions
          THEN 'issued_paired' ELSE 'issued_unpaired' END
      END END AS decision
  FROM facts h JOIN active a ON a.context_key=h.context_key
  LEFT JOIN facts m ON m.context_key=h.context_key AND m.session_key=h.session_key AND m.lap=h.lap+1
  LEFT JOIN facts t ON t.context_key=h.context_key AND t.session_key=h.session_key AND t.lap=h.lap+2
  WHERE h.sealed_at IS NOT NULL AND h.fact->>'sessionType'='Race'
), classified AS (
  SELECT r.owner, r.route,
    CASE WHEN r.route='other' THEN 'no_supported_observation'
      WHEN r.matches IS NOT TRUE THEN 'source_mismatch'
      WHEN r.pit_lap OR r.driver_changed OR r.added<>0 OR r.obs#>>'{driverNameContinuity,value}'='changed'
        OR 'true'::jsonb IN (r.obs#>'{fuelQuality,pitRoad}',r.obs#>'{fuelQuality,driverChanged}',
          r.obs#>'{fuelQuality,resetOrTow}',r.obs#>'{fuelQuality,refuel}') THEN 'safety_veto'
      WHEN (r.coverage ? 'fuel') IS NOT TRUE THEN 'fuel_missing'
      WHEN r.route='v2' THEN CASE
        WHEN r.complete IS NOT TRUE THEN 'incomplete'
        WHEN r.first_l IS NULL OR r.last_l IS NULL THEN 'anchors_missing'
        WHEN r.witness IS NOT TRUE THEN 'no_delivery_witness'
        WHEN v.qualified_data IS NOT NULL THEN 'usable' ELSE 'not_qualified' END
      WHEN NOT (r.obs->'lineV1' ?& ARRAY['startMl','endMl']) THEN 'anchors_missing'
      WHEN c.revision IS NULL THEN 'line_ineligible'
      WHEN NOT (c.base ?& ARRAY['startMl','endMl']) THEN 'fuel_channel_rejected'
      WHEN f.sealed_at IS NULL THEN 'not_sealed' ELSE 'usable' END AS outcome,
    CASE WHEN r.route='v2' THEN 'not_line' ELSE coalesce(d.decision,'none') END AS forecast
  FROM receipts r
  LEFT JOIN eligible c ON c.revision=r.id
  LEFT JOIN facts f ON f.revision=r.id
  LEFT JOIN decisions d ON d.revision=r.id
  -- Immutable worker qualification, not a reconstruction from mutable latest.
  LEFT JOIN pitwall_learning.fuel_visibility v ON r.route='v2' AND v.source_revision_id=r.id
    AND v.owner_user_id=r.owner AND v.policy_version=r.policy AND v.first_visible_at<=statement_timestamp()
    AND v.qualified_data->>'sessionType'='Race' AND v.qualified_data->>'revision'=r.id::text
    AND v.qualified_data->>'owner'=r.owner::text AND v.qualified_data->>'device'=r.device_id
    AND v.qualified_data->'lap'=to_jsonb(r.lap_number) AND v.qualified_data->'policyVersion'=to_jsonb(r.policy)
), cells AS (
  SELECT route,outcome,forecast,count(*) AS laps,count(DISTINCT owner)>=5 AS visible
  FROM classified GROUP BY route,outcome,forecast
)
-- Disjoint cells only: never return a grand total from which a small cell can be recovered.
SELECT jsonb_build_object('state', CASE WHEN NOT EXISTS (SELECT FROM settings) THEN 'disabled'
  WHEN count(*)=0 THEN 'no_data' WHEN NOT bool_or(visible) THEN 'suppressed'
  WHEN bool_and(visible) THEN 'observed' ELSE 'partial' END,
  'cells',coalesce(jsonb_agg(jsonb_build_array(route,outcome,forecast,laps)
    ORDER BY route COLLATE "C",outcome COLLATE "C",forecast COLLATE "C") FILTER (WHERE visible),'[]'::jsonb))
FROM cells HAVING current_user IN ('postgres','supabase_admin') AND session_user=current_user;
ROLLBACK;
