-- One operational summary, not a model or training source. No contributor keys.
BEGIN;
CREATE TABLE pitwall_learning.intelligence_v1 (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  invalidated_at timestamptz NOT NULL DEFAULT '-infinity',
  generated_at timestamptz,
  rows_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(rows_json) = 'array')
);
INSERT INTO pitwall_learning.intelligence_v1 DEFAULT VALUES;
ALTER TABLE pitwall_learning.intelligence_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pitwall_learning.intelligence_v1 FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;

-- Anonymous totals cannot be selectively withdrawn. Clear the entire cache on
-- permission changes, including deletion and re-enrolment. Keep a high-water
-- mark so a delayed publisher cannot simply restore the discarded snapshot.
CREATE FUNCTION pitwall_learning.invalidate_intelligence_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE pitwall_learning.intelligence_v1
  SET invalidated_at = greatest(clock_timestamp(), generated_at, invalidated_at),
      generated_at = NULL, rows_json = '[]' WHERE singleton;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pitwall_learning.invalidate_intelligence_v1() FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
CREATE TRIGGER invalidate_intelligence_v1 AFTER INSERT OR UPDATE OR DELETE ON pitwall_learning.account_policy
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
CREATE TRIGGER invalidate_intelligence_v1 AFTER INSERT OR UPDATE OR DELETE ON pitwall_learning.runtime_settings
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
CREATE TRIGGER invalidate_intelligence_v1 AFTER DELETE OR UPDATE OF id, owner_user_id, revoked_at, expires_at ON public.simhub_devices
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
-- Advance the fence again at transaction end: another session may have
-- started reading the old grants while this permission change was uncommitted.
CREATE CONSTRAINT TRIGGER fence_intelligence_v1 AFTER INSERT OR UPDATE OR DELETE ON pitwall_learning.account_policy
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
CREATE CONSTRAINT TRIGGER fence_intelligence_v1 AFTER INSERT OR UPDATE OR DELETE ON pitwall_learning.runtime_settings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
CREATE CONSTRAINT TRIGGER fence_intelligence_v1 AFTER DELETE OR UPDATE OF id, owner_user_id, revoked_at, expires_at ON public.simhub_devices
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
CREATE TRIGGER truncate_intelligence_v1 AFTER TRUNCATE ON public.simhub_devices
  EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
CREATE TRIGGER truncate_intelligence_v1 AFTER TRUNCATE ON pitwall_learning.account_policy
  EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();
CREATE TRIGGER truncate_intelligence_v1 AFTER TRUNCATE ON pitwall_learning.runtime_settings
  EXECUTE FUNCTION pitwall_learning.invalidate_intelligence_v1();

-- generatedAt must be the source cut (UTC milliseconds), not publication time.
CREATE FUNCTION pitwall_learning.replace_intelligence_v1(report jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  cut timestamptz;
  item jsonb;
  fields constant text[] := ARRAY['car','trackId','kind','blocks','cleanLaps','wheelSamples','rejected','issued','scored','mae','baselineMae'];
  reasons constant text[] := ARRAY['invalid_frame','discontinuity','missing_entry','missing_exit','missing_data','counter_conflict',
    'fuel_increase','wear_increase','stale_wear','unknown_pit','unproven_change','too_short','implausible_rate','lap_coverage','timing'];
BEGIN
  IF session_user <> 'postgres' OR current_setting('role') NOT IN ('none','postgres') THEN
    RAISE insufficient_privilege;
  END IF;
  IF jsonb_typeof(report) IS DISTINCT FROM 'object' OR jsonb_typeof(report->'rows') IS DISTINCT FROM 'array'
     OR jsonb_typeof(report->'generatedAt') IS DISTINCT FROM 'string' THEN RAISE invalid_parameter_value; END IF;
  IF report - ARRAY['generatedAt','rows'] <> '{}' OR jsonb_array_length(report->'rows') > 1000
     OR report->>'generatedAt' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
  THEN RAISE invalid_parameter_value; END IF;
  BEGIN
    cut := (report->>'generatedAt')::timestamptz;
  EXCEPTION WHEN data_exception THEN RAISE invalid_parameter_value;
  END;
  IF to_char(cut AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> report->>'generatedAt'
     OR cut > clock_timestamp() OR cut <= clock_timestamp() - interval '15 minutes'
  THEN RAISE invalid_parameter_value; END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(report->'rows') LOOP
    IF jsonb_typeof(item) <> 'object' THEN RAISE invalid_parameter_value; END IF;
    IF NOT (item ?& fields) OR item - fields <> '{}' OR jsonb_typeof(item->'car') <> 'string'
       OR (item->>'car') COLLATE "C" !~ '^[A-Za-z0-9_ .-]{1,80}$' OR btrim(item->>'car') <> item->>'car'
       OR item->>'kind' NOT IN ('race','practice','offline testing') OR jsonb_typeof(item->'kind') <> 'string'
       OR jsonb_typeof(item->'rejected') <> 'object' THEN RAISE invalid_parameter_value; END IF;
    IF (item->'rejected') - reasons <> '{}' OR EXISTS (
      SELECT FROM jsonb_each((item - ARRAY['car','kind','mae','baselineMae','rejected']) || (item->'rejected'))
      WHERE jsonb_typeof(value) <> 'number' OR value::text !~ '^[0-9]{1,10}$' OR value > '2147483647'::jsonb
    ) OR item->'trackId' = '0'::jsonb OR item->'scored' > item->'issued' THEN RAISE invalid_parameter_value; END IF;
    IF item->'scored' = '0'::jsonb THEN
      IF item->'mae' <> 'null' OR item->'baselineMae' <> 'null' THEN RAISE invalid_parameter_value; END IF;
    ELSIF jsonb_typeof(item->'mae') <> 'number' OR jsonb_typeof(item->'baselineMae') <> 'number'
      OR item->'mae' NOT BETWEEN '0'::jsonb AND '5'::jsonb OR item->'baselineMae' NOT BETWEEN '0'::jsonb AND '5'::jsonb
    THEN RAISE invalid_parameter_value; END IF;
  END LOOP;
  IF EXISTS (SELECT FROM jsonb_array_elements(report->'rows') r GROUP BY r->'car',r->'trackId',r->'kind' HAVING count(*) > 1)
  THEN RAISE invalid_parameter_value; END IF;

  UPDATE pitwall_learning.intelligence_v1 SET generated_at = cut, rows_json = report->'rows'
  WHERE singleton AND cut > invalidated_at AND (generated_at IS NULL OR cut > generated_at);
  IF NOT FOUND THEN RAISE invalid_parameter_value; END IF;
END $$;
REVOKE ALL ON FUNCTION pitwall_learning.replace_intelligence_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
GRANT EXECUTE ON FUNCTION pitwall_learning.replace_intelligence_v1(jsonb) TO postgres;

CREATE FUNCTION public.admin_intelligence_v1() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  cut timestamptz;
  tyres jsonb;
  pit jsonb;
BEGIN
  IF auth.uid() IS NULL OR public.can_manage_simhub() IS NOT TRUE
    OR public.has_role(auth.uid(),'super_admin'::public.app_role) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;

  -- Expiration needs no UPDATE, so check the moving boundary on every read.
  SELECT i.generated_at, i.rows_json INTO cut, tyres FROM pitwall_learning.intelligence_v1 i
    JOIN pitwall_learning.runtime_settings s ON s.id=1 AND s.capture_enabled AND s.shadow_enabled AND s.worker_enabled
    WHERE i.singleton AND i.generated_at <= statement_timestamp()
      AND NOT EXISTS (SELECT FROM public.simhub_devices d WHERE d.expires_at BETWEEN i.generated_at AND statement_timestamp());
  IF cut IS NULL OR cut <= statement_timestamp() - interval '15 minutes' THEN tyres := '[]'; END IF;

  -- Independent, live v2 counts only. No driver readiness or cross-account fit.
  SELECT jsonb_agg(jsonb_build_object('car',car,'trackId',track_id,'visits',visits,'paired',paired) ORDER BY car,track_id)
    INTO pit FROM (
      SELECT v.car,v.track_id,count(*)::integer AS visits,count(v.stretch_seconds)::integer AS paired
      FROM pitwall_learning.pit_loss_v2 v
      JOIN pitwall_learning.pit_visit_grants a USING (device_id,owner_user_id,policy_version)
      WHERE v.received_at BETWEEN greatest(a.updated_at,statement_timestamp()-make_interval(days=>a.retention_source_days)) AND statement_timestamp()
        AND v.car COLLATE "C" ~ '^[A-Za-z0-9_ .-]{1,80}$' AND v.car=btrim(v.car)
      GROUP BY v.car,v.track_id ORDER BY v.car,v.track_id LIMIT 1000
    ) totals;
  RETURN jsonb_build_object('generatedAt',to_char(cut AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'rows',tyres,'pit',coalesce(pit,'[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.admin_intelligence_v1() FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
GRANT EXECUTE ON FUNCTION public.admin_intelligence_v1() TO authenticated;
COMMIT;
