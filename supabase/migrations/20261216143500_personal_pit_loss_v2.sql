-- Only new, policy-bound visits: v1 lacks layout ID and observed race identity.
BEGIN;
-- Sharing never provisions learning: even an all-false placeholder blocks
-- fuel_worker_provision. Keep the personal consent timestamp and rights intact.
CREATE OR REPLACE FUNCTION public.pitwall_set_pooling(p_enabled boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_owner uuid := auth.uid();
BEGIN
  IF v_owner IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'unauthenticated');
  END IF;
  IF p_enabled IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'missing_value');
  END IF;

  UPDATE pitwall_learning.account_policy
     SET pooling_enabled = p_enabled,
         policy_version = CASE WHEN p_enabled THEN greatest(policy_version, 2) ELSE policy_version END,
         updated_by = v_owner
   WHERE owner_user_id = v_owner;
  IF NOT FOUND AND p_enabled THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'missing_policy');
  END IF;
  RETURN jsonb_build_object('ok', true, 'poolingEnabled', p_enabled);
END $$;

CREATE OR REPLACE FUNCTION public.pitwall_pooling_state() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_value boolean;
BEGIN
  IF v_owner IS NULL THEN
    RETURN jsonb_build_object('source', 'unauthenticated', 'poolingEnabled', false);
  END IF;
  SELECT pooling_enabled INTO v_value
    FROM pitwall_learning.account_policy WHERE owner_user_id = v_owner;
  RETURN jsonb_build_object(
    'source', CASE WHEN v_value IS NULL THEN 'default' ELSE 'policy' END,
    'poolingEnabled', coalesce(v_value, false));
END $$;
REVOKE ALL ON FUNCTION public.pitwall_set_pooling(boolean), public.pitwall_pooling_state() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pitwall_set_pooling(boolean), public.pitwall_pooling_state() TO authenticated, service_role;

-- v1 and v2 receive the same array. Enforce gross-only at the legacy sink,
-- including service_role calls to ingest_pit_visits outside the latest trigger.
ALTER TABLE pitwall_learning.pit_visits ADD COLUMN capture_policy_version integer,
  ADD COLUMN pool_at_capture boolean;

CREATE VIEW pitwall_learning.pit_visit_grants WITH (security_invoker=true) AS
SELECT d.id AS device_id, a.owner_user_id, a.policy_version, a.pooling_enabled,
       a.updated_at, a.retention_source_days
FROM public.simhub_devices d JOIN pitwall_learning.account_policy a USING (owner_user_id)
JOIN pitwall_learning.runtime_settings s ON s.id = 1
WHERE d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > statement_timestamp())
  AND s.capture_enabled AND s.observation_enabled AND a.capture_enabled AND a.personal_fit_enabled AND a.serving_enabled;
REVOKE ALL ON pitwall_learning.pit_visit_grants FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION pitwall_learning.guard_legacy_pit_visit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5ms' AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.stretch_seconds := OLD.stretch_seconds;
    NEW.capture_policy_version := OLD.capture_policy_version;
    NEW.pool_at_capture := OLD.pool_at_capture;
    RETURN NEW;
  END IF;
  NEW.stretch_seconds := NULL;
  SELECT g.policy_version, g.pooling_enabled INTO NEW.capture_policy_version, NEW.pool_at_capture
  FROM pitwall_learning.pit_visit_grants g
  WHERE g.device_id = NEW.device_id AND g.owner_user_id = NEW.owner_user_id
    AND NEW.observed_at >= g.updated_at AND NEW.created_at >= g.updated_at;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pitwall_learning.guard_legacy_pit_visit() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_legacy_pit_visit BEFORE INSERT OR UPDATE ON pitwall_learning.pit_visits
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.guard_legacy_pit_visit();
CREATE OR REPLACE TRIGGER capture_pit_visits AFTER INSERT OR UPDATE OF v3_normalized ON public.simhub_telemetry_latest
  FOR EACH ROW WHEN (NEW.v3_normalized->'observationPolicyRequested' = 'true'::jsonb
    AND NEW.v3_normalized#>'{session,isInCar}' = 'true'::jsonb
    AND NEW.v3_normalized#>>'{session,observedSessionId}' ~ '^sim-(sub|event|uid)[1-9][0-9]{0,18}-s[0-9]{1,4}$')
  EXECUTE FUNCTION pitwall_learning.capture_pit_visits();

-- Leave earlier rows intact. Missing historical sharing provenance is not
-- permission to pool. The circuit reader also checks today's pooling switch.
CREATE VIEW pitwall_learning.eligible_pit_visits WITH (security_invoker=true) AS
SELECT v.*, g.pooling_enabled AS pool_now FROM pitwall_learning.pit_visits v
JOIN pitwall_learning.pit_visit_grants g USING (owner_user_id, device_id)
WHERE (v.capture_policy_version IS NULL OR v.capture_policy_version = g.policy_version)
  AND v.created_at >= g.updated_at AND v.observed_at >= g.updated_at
  AND v.created_at >= statement_timestamp() - make_interval(days => g.retention_source_days)
  AND v.race_verified AND lower(btrim(v.session_type)) = 'race';
CREATE VIEW pitwall_learning.pooled_pit_visits WITH (security_invoker=true) AS
SELECT * FROM pitwall_learning.eligible_pit_visits WHERE pool_at_capture IS TRUE AND pool_now IS TRUE;
REVOKE ALL ON pitwall_learning.eligible_pit_visits, pitwall_learning.pooled_pit_visits FROM PUBLIC, anon, authenticated, service_role;

-- Redirect only the table reference, preserving existing signatures, defaults,
-- grants and thresholds. The older text overload is not installed everywhere.
DO $redirect$
DECLARE fn regprocedure; body text; target text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['pitwall_learning.circuit_pit_loss(text,text)'::regprocedure,
    'public.pitwall_pit_loss_learned_v1(text,text,text)'::regprocedure,
    to_regprocedure('public.pitwall_pit_loss_v1(text,text,text)')] LOOP
    CONTINUE WHEN fn IS NULL;
    body := pg_get_functiondef(fn);
    IF cardinality(string_to_array(body,'FROM pitwall_learning.pit_visits')) <> 2 THEN
      RAISE EXCEPTION 'Unexpected legacy pit reader: %', fn;
    END IF;
    target := CASE WHEN fn = 'pitwall_learning.circuit_pit_loss(text,text)'::regprocedure
      THEN 'FROM pitwall_learning.pooled_pit_visits' ELSE 'FROM pitwall_learning.eligible_pit_visits' END;
    EXECUTE replace(body,'FROM pitwall_learning.pit_visits',target);
  END LOOP;
END $redirect$;

CREATE TABLE pitwall_learning.pit_loss_v2 (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_user_id uuid NOT NULL REFERENCES pitwall_learning.account_policy(owner_user_id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.simhub_devices(id) ON DELETE CASCADE,
  policy_version integer NOT NULL,
  driver text NOT NULL,
  car text NOT NULL,
  track_id integer NOT NULL CHECK (track_id > 0),
  race text NOT NULL,
  received_at timestamptz NOT NULL,
  entry_pct numeric(6,5) NOT NULL CHECK (entry_pct >= 0 AND entry_pct < 1),
  exit_pct numeric(6,5) NOT NULL CHECK (exit_pct >= 0 AND exit_pct < 1 AND exit_pct <> entry_pct),
  lane_seconds numeric(6,3) NOT NULL CHECK (lane_seconds BETWEEN 3 AND 300),
  standing_seconds numeric(6,3) NOT NULL CHECK (standing_seconds BETWEEN 0 AND 180 AND standing_seconds < lane_seconds),
  stretch_seconds numeric(6,3) CHECK (stretch_seconds > 0 AND stretch_seconds < lane_seconds),
  -- No visit UID in v3. A reconnect or a changed estimate isn't a new stop.
  UNIQUE (owner_user_id, driver, car, track_id, race, entry_pct, exit_pct, lane_seconds)
);
CREATE INDEX pit_loss_v2_recent ON pitwall_learning.pit_loss_v2(owner_user_id, driver, car, track_id, received_at DESC, id DESC);
CREATE INDEX pit_loss_v2_device ON pitwall_learning.pit_loss_v2(device_id);
ALTER TABLE pitwall_learning.pit_loss_v2 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pitwall_learning.pit_loss_v2 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE pitwall_learning.pit_loss_v2_id_seq FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION pitwall_learning.capture_pit_loss_v2() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5ms' AS $$
DECLARE
  f jsonb := NEW.v3_normalized;
  ident jsonb := f->'identity';
  pilot text := btrim(ident->>'currentDriverId');
  vehicle text := btrim(ident->>'carId');
  layout integer;
  observed text := f#>>'{session,observedSessionId}';
  policy integer;
  keep_days integer;
BEGIN
  -- Same frame as simhub_persist_v3; never use a display name or a device default.
  IF (f->'protocolVersion' = '3'::jsonb AND f->'observationPolicyRequested' = 'true'::jsonb
      AND f->'sequence' = to_jsonb(NEW.sequence)
      AND f->'transportSessionId' = to_jsonb(NEW.session_id) AND NEW.session_id ~ '[^[:space:]]'
      AND (f->>'ownerUserId' IS NULL OR f->>'ownerUserId' = NEW.owner_user_id::text)
      AND (f->>'deviceId' IS NULL OR f->>'deviceId' = NEW.device_id::text)
      AND lower(btrim(f#>>'{session,sessionType}')) = 'race' AND f#>'{session,isInCar}' = 'true'::jsonb
      AND observed ~ '^sim-(sub|event|uid)[1-9][0-9]{0,18}-s[0-9]{1,4}$'
      AND jsonb_typeof(ident->'currentDriverId') = 'string' AND pilot = NEW.current_driver_id
      AND length(pilot) BETWEEN 1 AND 120 AND pilot ~ '[^[:space:]]'
      AND jsonb_typeof(ident->'carId') = 'string' AND vehicle = NEW.car_id
      AND length(vehicle) BETWEEN 1 AND 120 AND vehicle ~ '[^[:space:]]'
      AND jsonb_typeof(ident->'trackId') = 'number' AND ident->>'trackId' ~ '^[1-9][0-9]{0,9}$'
      AND jsonb_array_length(f->'pitVisits') BETWEEN 1 AND 50) IS NOT TRUE THEN RETURN NEW; END IF;
  IF (ident->>'trackId')::bigint > 2147483647 THEN RETURN NEW; END IF;
  layout := (ident->>'trackId')::integer;

  SELECT a.policy_version, a.retention_source_days INTO policy, keep_days
  FROM public.simhub_devices d JOIN pitwall_learning.account_policy a USING (owner_user_id)
  JOIN pitwall_learning.runtime_settings s ON s.id = 1
  WHERE d.id = NEW.device_id AND d.owner_user_id = NEW.owner_user_id AND d.revoked_at IS NULL
    AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())
    AND s.capture_enabled AND s.observation_enabled AND a.capture_enabled AND a.personal_fit_enabled AND a.serving_enabled
    AND NEW.received_at >= a.updated_at AND NEW.received_at <= clock_timestamp();
  IF NOT FOUND THEN RETURN NEW; END IF;

  -- Serialize only rare completed stops, not normal frames. Never wait for another device.
  IF NOT pg_try_advisory_xact_lock(143500, hashtext(NEW.owner_user_id::text)) THEN RETURN NEW; END IF;
  WITH typed AS MATERIALIZED (
    SELECT ord, (v->>'entryPct')::numeric AS entry, (v->>'exitPct')::numeric AS exit,
      (v->>'laneSeconds')::numeric AS lane, (v->>'standingSeconds')::numeric AS standing,
      (v->>'stretchSeconds')::numeric AS stretch
    FROM jsonb_array_elements(f->'pitVisits') WITH ORDINALITY AS visits(v,ord)
    WHERE v->'jumped' = 'false'::jsonb AND v->>'skipped' IS NULL
      AND jsonb_typeof(v->'entryPct') = 'number' AND jsonb_typeof(v->'exitPct') = 'number'
      AND jsonb_typeof(v->'laneSeconds') = 'number' AND jsonb_typeof(v->'standingSeconds') = 'number'
      AND (v->>'stretchSeconds' IS NULL OR jsonb_typeof(v->'stretchSeconds') = 'number')
      AND v - ARRAY['entryPct','exitPct','laneSeconds','standingSeconds','stretchSeconds','jumped','skipped'] = '{}'::jsonb
  )
  INSERT INTO pitwall_learning.pit_loss_v2(owner_user_id, device_id, policy_version, driver, car, track_id,
    race, received_at, entry_pct, exit_pct, lane_seconds, standing_seconds, stretch_seconds)
  SELECT NEW.owner_user_id, NEW.device_id, policy, pilot, vehicle, layout, observed, NEW.received_at,
    mod(round(entry,5),1), mod(round(exit,5),1), lane, standing, stretch
  FROM typed WHERE entry BETWEEN 0 AND 1 AND exit BETWEEN 0 AND 1
    AND mod(round(entry,5),1) <> mod(round(exit,5),1)
    AND lane BETWEEN 3 AND 300 AND standing BETWEEN 0 AND 180 AND round(standing,3) < round(lane,3)
    AND (stretch IS NULL OR (round(stretch,3) > 0 AND round(stretch,3) < round(lane,3)))
  ORDER BY ord ON CONFLICT DO NOTHING;
  IF FOUND THEN
    DELETE FROM pitwall_learning.pit_loss_v2 WHERE id IN (
      SELECT id FROM (
        SELECT id, received_at, policy_version, row_number() OVER (ORDER BY received_at DESC, id DESC) AS pos
        FROM pitwall_learning.pit_loss_v2
        WHERE owner_user_id = NEW.owner_user_id AND driver = pilot AND car = vehicle AND track_id = layout
      ) recent WHERE pos > 50 OR policy_version <> policy OR received_at < now() - make_interval(days => keep_days)
    );
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'personal pit loss capture skipped (%)', SQLSTATE;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pitwall_learning.capture_pit_loss_v2() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER capture_pit_loss_v2 AFTER INSERT OR UPDATE OF v3_normalized ON public.simhub_telemetry_latest
  FOR EACH ROW WHEN (jsonb_typeof(NEW.v3_normalized->'pitVisits') = 'array' AND NEW.v3_normalized->'pitVisits' <> '[]'::jsonb)
  EXECUTE FUNCTION pitwall_learning.capture_pit_loss_v2();

CREATE FUNCTION public.pitwall_pit_loss_learned_v2(p_car text, p_track_id integer, p_driver text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  uid uuid := auth.uid();
  source text;
  n integer := 0;
  last_lane numeric; last_standing numeric;
  lane numeric; standing numeric; stretch numeric; loss numeric; last_loss numeric;
BEGIN
  IF uid IS NULL THEN source := 'unauthenticated';
  ELSIF (p_track_id > 0 AND p_car ~ '[^[:space:]]' AND p_driver ~ '[^[:space:]]') IS NOT TRUE THEN source := 'missing_context';
  ELSE
    WITH recent AS MATERIALIZED (
      SELECT v.* FROM pitwall_learning.pit_loss_v2 v
      JOIN pitwall_learning.pit_visit_grants a USING (device_id, owner_user_id, policy_version)
      WHERE v.owner_user_id = uid AND v.car = btrim(p_car) AND v.track_id = p_track_id AND v.driver = btrim(p_driver)
        AND v.received_at >= a.updated_at AND v.received_at >= statement_timestamp() - make_interval(days => a.retention_source_days)
      ORDER BY v.received_at DESC, v.id DESC LIMIT 50
    ), paired AS MATERIALIZED (
      SELECT * FROM recent WHERE stretch_seconds IS NOT NULL
    ),
    -- Largest rectangle on the circular entry/exit axes. Its lower edges must
    -- each touch a sample. Unlike radius clustering this never chains distant stops.
    best AS (
      SELECT array_agg(v.id) AS ids FROM (SELECT DISTINCT entry_pct AS x FROM paired) e
      CROSS JOIN (SELECT DISTINCT exit_pct AS y FROM paired) z
      JOIN paired v ON mod(v.exit_pct - y + 1, 1) <= .01
      WHERE mod(v.entry_pct - x + 1, 1) <= .01
      GROUP BY x,y ORDER BY count(*) DESC, max(v.received_at) DESC, max(v.id) DESC, x,y LIMIT 1
    ), cohort AS (
      SELECT v.* FROM paired v JOIN best ON v.id = ANY(best.ids)
    )
    SELECT r.lane_seconds, r.standing_seconds, c.*
    INTO last_lane, last_standing, n, lane, standing, stretch, loss, last_loss
    FROM (SELECT * FROM recent ORDER BY received_at DESC, id DESC LIMIT 1) r
    CROSS JOIN LATERAL (
      SELECT count(*) AS samples,
        percentile_cont(.5) WITHIN GROUP (ORDER BY lane_seconds) AS lane,
        percentile_cont(.5) WITHIN GROUP (ORDER BY standing_seconds) AS standing,
        percentile_cont(.5) WITHIN GROUP (ORDER BY stretch_seconds) AS stretch,
        percentile_cont(.5) WITHIN GROUP (ORDER BY lane_seconds - stretch_seconds) AS loss,
        max(lane_seconds - stretch_seconds) FILTER (WHERE id = r.id) AS last_loss
      FROM cohort
    ) c;
    n := coalesce(n,0);
    source := CASE WHEN last_lane IS NULL THEN 'none' WHEN n < 3 THEN 'insufficient' ELSE 'personal' END;
  END IF;
  RETURN jsonb_build_object('source',source,'samples',n,
    'laneSeconds',CASE WHEN n >= 3 THEN round(lane,3) END,
    'standingSeconds',CASE WHEN n >= 3 THEN round(standing,3) END,
    'stretchSeconds',CASE WHEN n >= 3 THEN round(stretch,3) END,
    'lossSeconds',CASE WHEN n >= 3 THEN round(loss,3) END,
    'lastLossSeconds',CASE WHEN n >= 3 THEN last_loss END,
    'lastLaneSeconds',last_lane,'lastStandingSeconds',last_standing);
END $$;
REVOKE ALL ON FUNCTION public.pitwall_pit_loss_learned_v2(text,integer,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pitwall_pit_loss_learned_v2(text,integer,text) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
