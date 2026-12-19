-- Additive. Existing hosts MUST import and verify the host selection before Edge cutover.
BEGIN;
CREATE SCHEMA simhub_updates;
REVOKE ALL ON SCHEMA simhub_updates FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION simhub_updates.parts(v text) RETURNS integer[]
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN v ~ '^[0-9]{1,5}([.][0-9]{1,5}){3}$' THEN string_to_array(v,'.')::integer[] END
$$;
REVOKE ALL ON FUNCTION simhub_updates.parts(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE simhub_updates.policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  minimum text CHECK (minimum IS NULL OR simhub_updates.parts(minimum) IS NOT NULL),
  recommended text CHECK (recommended IS NULL OR simhub_updates.parts(recommended) IS NOT NULL),
  CHECK (simhub_updates.parts(minimum) <= simhub_updates.parts(recommended))
);
INSERT INTO simhub_updates.policy DEFAULT VALUES;
CREATE TABLE simhub_updates.holds (
  device_id uuid PRIMARY KEY REFERENCES public.simhub_devices(id) ON DELETE CASCADE,
  minimum text NOT NULL CHECK (simhub_updates.parts(minimum) IS NOT NULL)
);
ALTER TABLE simhub_updates.policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE simhub_updates.holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON simhub_updates.policy, simhub_updates.holds FROM PUBLIC, anon, authenticated, service_role;

-- Owner view: only the existing trusted device lookup may read this projection.
-- No token hash or raw health record is returned by a browser RPC.
CREATE VIEW public.simhub_ingest_devices AS
SELECT d.id, d.owner_user_id, d.race_id, d.team_id, d.endurance_event_id, d.endurance_team_id,
       d.device_status, d.device_role, d.revoked_at, d.connector_id, d.device_name, d.token_hash, d.expires_at,
       CASE WHEN b.minimum IS NOT NULL AND (p.minimum IS NULL OR
         string_to_array(b.minimum,'.')::integer[] > string_to_array(p.minimum,'.')::integer[])
         THEN b.minimum ELSE p.minimum END AS minimum,
       p.recommended, h.connector_version AS health_version, h.received_at AS health_at
FROM public.simhub_devices d CROSS JOIN simhub_updates.policy p
LEFT JOIN simhub_updates.holds b ON b.device_id = d.id
LEFT JOIN public.simhub_device_health h ON h.device_id = d.id;
REVOKE ALL ON public.simhub_ingest_devices FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
GRANT SELECT ON public.simhub_ingest_devices TO service_role;

-- One effective floor and version source for both read scopes.
CREATE VIEW simhub_updates.device_status AS
  WITH active AS (
    SELECT d.id, d.owner_user_id, d.minimum, d.recommended,
      CASE WHEN t.connector_version IS NOT NULL AND (d.health_version IS NULL OR t.received_at > d.health_at)
           THEN t.connector_version ELSE d.health_version END AS version
    FROM public.simhub_ingest_devices d
    LEFT JOIN public.simhub_telemetry_latest t ON t.device_id = d.id
    WHERE d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > now())
  )
  SELECT o.id, o.owner_user_id, o.version, o.minimum, o.recommended,
    o.minimum IS NOT NULL AND coalesce(simhub_updates.parts(o.version) < simhub_updates.parts(o.minimum), true) AS required,
    coalesce(simhub_updates.parts(o.version) < simhub_updates.parts(o.recommended), false) AS available
  FROM active o;
REVOKE ALL ON simhub_updates.device_status FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;

CREATE FUNCTION public.get_simhub_update_status()
RETURNS TABLE(device_id uuid, installed text, minimum text, recommended text, required boolean, available boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE insufficient_privilege; END IF;
  RETURN QUERY SELECT s.id, s.version, s.minimum, s.recommended, s.required, s.available
    FROM simhub_updates.device_status s WHERE s.owner_user_id = auth.uid();
END $$;

CREATE FUNCTION public.get_simhub_update_fleet()
RETURNS TABLE(device_id uuid, installed text, minimum text, recommended text, required boolean, available boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL OR public.can_manage_simhub() IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  RETURN QUERY SELECT s.id, s.version, s.minimum, s.recommended, s.required, s.available
    FROM simhub_updates.device_status s;
END $$;

CREATE FUNCTION public.get_simhub_update_admin() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL OR public.can_manage_simhub() IS NOT TRUE
     OR public.has_role(auth.uid(),'super_admin'::public.app_role) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  RETURN (SELECT jsonb_build_object('minimum',minimum,'recommended',recommended) FROM simhub_updates.policy);
END $$;

CREATE FUNCTION public.set_simhub_update_admin(p_minimum text, p_recommended text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.get_simhub_update_admin(); -- same fail-closed authorization before writing
  UPDATE simhub_updates.policy SET minimum=p_minimum, recommended=p_recommended WHERE singleton;
  RETURN public.get_simhub_update_admin();
END $$;

-- Explicit per-device floor. Clearing it never overrides a global minimum.
CREATE FUNCTION public.set_simhub_update_hold(p_device_id uuid, p_minimum text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.get_simhub_update_admin();
  IF p_minimum IS NULL THEN
    DELETE FROM simhub_updates.holds WHERE device_id=p_device_id;
  ELSE
    IF NOT EXISTS (SELECT FROM public.simhub_devices WHERE id=p_device_id AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())) THEN RAISE invalid_parameter_value; END IF;
    INSERT INTO simhub_updates.holds VALUES(p_device_id,p_minimum)
      ON CONFLICT (device_id) DO UPDATE SET minimum=excluded.minimum;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.get_simhub_update_status(), public.get_simhub_update_admin(),
  public.get_simhub_update_fleet(),
  public.set_simhub_update_admin(text,text), public.set_simhub_update_hold(uuid,text)
  FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
GRANT EXECUTE ON FUNCTION public.get_simhub_update_status(), public.get_simhub_update_admin(),
  public.get_simhub_update_fleet(),
  public.set_simhub_update_admin(text,text), public.set_simhub_update_hold(uuid,text) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
