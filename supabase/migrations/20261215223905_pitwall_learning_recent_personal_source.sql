-- Replace only the installed worker function; never create a new callable API.
DO $$ BEGIN
 IF to_regprocedure('pitwall_learning.fuel_worker_provision(integer)') IS NULL THEN
  RAISE EXCEPTION 'missing fuel worker provisioner';
 END IF;
END $$;
CREATE OR REPLACE FUNCTION pitwall_learning.fuel_worker_provision(p_limit integer DEFAULT 100)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pitwall_learning', 'pg_temp'
AS $function$
DECLARE changed integer;
BEGIN
 IF NOT pitwall_learning.fuel_worker_allowed() OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 OR NOT EXISTS(
   SELECT 1 FROM pitwall_learning.runtime_settings WHERE id=1 AND automatic_personal_enrollment AND capture_enabled
 ) THEN RETURN 0; END IF;
 WITH eligible AS (
  SELECT DISTINCT d.owner_user_id FROM public.simhub_devices d
  JOIN public.simhub_device_health h ON h.device_id=d.id JOIN auth.users u ON u.id=d.owner_user_id
  WHERE (d.device_status IN ('active_binding','active_unbound','bound','active')
    -- 'inactive' can be a paired personal sender without a team. Require
    -- a newly accepted frame, not just a heartbeat or an old attachment.
    OR (d.device_status='inactive' AND d.device_role IS NULL
        AND d.race_id IS NULL AND d.team_id IS NULL AND d.expires_at IS NULL
        AND d.endurance_event_id IS NULL AND d.endurance_team_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.simhub_telemetry_latest t
          WHERE t.device_id=d.id AND t.owner_user_id=d.owner_user_id
            AND t.session_id=d.last_session_id AND t.sequence=d.last_sequence
            AND t.received_at=d.last_seen_at AND t.received_at>=d.paired_at
            AND t.received_at>=d.updated_at AND t.received_at<=clock_timestamp()
            AND t.received_at>clock_timestamp()-interval '5 minutes'
            AND t.connector_version=h.connector_version
            AND t.v3_normalized->'observationPolicyRequested'='true'::jsonb
            AND EXISTS (SELECT 1 FROM pitwall_learning.runtime_settings
                        WHERE id=1 AND observation_enabled AND t.received_at>=fuel_collection_started_at)
        )))
   AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())
   AND d.revoked_at IS NULL
   AND d.last_seen_at>clock_timestamp()-interval '30 days'
   AND pitwall_learning.connector_supports_fuel_learning(h.connector_version)
   AND NOT EXISTS(SELECT 1 FROM pitwall_learning.account_policy a WHERE a.owner_user_id=d.owner_user_id)
  ORDER BY d.owner_user_id LIMIT p_limit
 ) INSERT INTO pitwall_learning.account_policy(owner_user_id,capture_enabled,personal_fit_enabled,serving_enabled,pooling_enabled)
 SELECT owner_user_id,true,true,true,false FROM eligible ON CONFLICT(owner_user_id) DO NOTHING;
 GET DIAGNOSTICS changed=ROW_COUNT; RETURN changed;
END $function$;
