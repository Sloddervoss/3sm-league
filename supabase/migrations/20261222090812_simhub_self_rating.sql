-- Sports Car session snapshot, not race results. No telemetry changes.
-- Edge authenticates the device and admits live/in-car V3 only. A profile
-- link alone isn't proof of account ownership: require a matching SDK player.
BEGIN;

CREATE SCHEMA rating_sync;
REVOKE ALL ON SCHEMA rating_sync FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE rating_sync.consent (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(user_id) ON DELETE CASCADE,
  customer_id integer NOT NULL CHECK (customer_id > 0),
  -- Private ordering fence, including identical observations. No sample log.
  last_capture timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE rating_sync.consent ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rating_sync.consent FROM PUBLIC, anon, authenticated, service_role;

-- The existing unique index is textual. Reject noncanonical links and
-- numeric collisions with legacy zero-padded links, without changing them.
CREATE FUNCTION rating_sync.customer(p_user uuid) RETURNS integer
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN p.iracing_id ~ '^[1-9][0-9]{0,9}$' THEN
    CASE WHEN p.iracing_id::bigint <= 2147483647 THEN p.iracing_id::integer END
  END
  FROM public.profiles p
  WHERE p.user_id = p_user AND NOT EXISTS (
    SELECT FROM public.profiles other
    WHERE other.user_id <> p_user
      AND ltrim(btrim(other.iracing_id), '0') = p.iracing_id
  )
$$;

-- Consent can be withdrawn before relinking. Keep provenance separately,
-- without retaining a customer ID or rating after withdrawal.
CREATE TABLE rating_sync.last_write (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(user_id) ON DELETE CASCADE,
  written_at timestamptz NOT NULL
);
ALTER TABLE rating_sync.last_write ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rating_sync.last_write FROM PUBLIC, anon, authenticated, service_role;
CREATE FUNCTION rating_sync.unlink() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM rating_sync.consent WHERE user_id = OLD.user_id;
  DELETE FROM rating_sync.last_write WHERE user_id = OLD.user_id
    AND written_at = OLD.rating_updated_at;
  IF FOUND AND NEW.rating_updated_at IS NOT DISTINCT FROM OLD.rating_updated_at
      AND NEW.rating_source = 'imported' THEN
    NEW.irating := NULL;
    NEW.safety_rating := NULL;
    NEW.rating_updated_at := NULL;
    NEW.rating_source := 'self';
  END IF;
  DELETE FROM rating_sync.last_write WHERE user_id = OLD.user_id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION rating_sync.customer(uuid), rating_sync.unlink()
  FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER revoke_rating_sync BEFORE UPDATE ON public.profiles
  FOR EACH ROW WHEN (OLD.iracing_id IS DISTINCT FROM NEW.iracing_id)
  EXECUTE FUNCTION rating_sync.unlink();

CREATE FUNCTION public.get_my_rating_sync() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  -- Show the saved preference even during a numeric collision, so the owner
  -- can revoke it. The ingest RPC independently rejects ambiguous links.
  SELECT EXISTS (SELECT FROM rating_sync.consent c WHERE c.user_id = auth.uid())
$$;

CREATE FUNCTION public.set_my_rating_sync(p_enabled boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  me uuid := auth.uid();
  customer integer;
BEGIN
  IF me IS NULL THEN RETURN false; END IF;
  PERFORM FROM public.profiles WHERE user_id = me FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_enabled THEN customer := rating_sync.customer(me); END IF;
  IF customer IS NULL THEN
    DELETE FROM rating_sync.consent WHERE user_id = me;
    RETURN false;
  END IF;
  INSERT INTO rating_sync.consent(user_id, customer_id) VALUES (me, customer)
    ON CONFLICT (user_id) DO NOTHING;
  RETURN public.get_my_rating_sync();
END $$;

CREATE FUNCTION public.simhub_self_rating(
  p_device_id uuid, p_owner_user_id uuid, p_captured_at timestamptz, p_sample jsonb
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  customer integer;
  idx numeric;
  ir numeric;
  sr numeric;
  license text;
  captured_after timestamptz;
  checked_at timestamptz;
BEGIN
  IF p_captured_at IS NULL THEN RETURN NULL; END IF;
  -- Lock through the write; skip contention rather than delay telemetry.
  PERFORM FROM public.simhub_devices d
    WHERE d.id = p_device_id AND d.owner_user_id = p_owner_user_id
      AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())
    FOR SHARE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM FROM public.profiles WHERE user_id = p_owner_user_id FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT c.customer_id, c.last_capture INTO customer, captured_after
    FROM rating_sync.consent c WHERE c.user_id = p_owner_user_id
      AND c.customer_id = rating_sync.customer(c.user_id);
  checked_at := clock_timestamp();
  IF customer IS NULL OR p_captured_at NOT BETWEEN checked_at - interval '90 seconds'
      AND checked_at + interval '5 seconds' THEN RETURN NULL; END IF;
  IF p_sample IS NULL THEN RETURN customer; END IF;

  IF jsonb_typeof(p_sample) <> 'object' THEN RETURN NULL; END IF;
  IF p_sample - ARRAY['userId','playerCarIdx','driverCarIdx','carIdx','category',
                      'iRating','licenseClass','safetyRating'] <> '{}'::jsonb
    OR p_sample->'userId' IS DISTINCT FROM to_jsonb(customer)
    OR p_sample->>'category' IS DISTINCT FROM 'sports_car'
    OR coalesce(p_sample->>'licenseClass','') NOT IN ('A','B','C','D','R')
    OR jsonb_typeof(p_sample->'carIdx') IS DISTINCT FROM 'number'
    OR p_sample->'playerCarIdx' IS DISTINCT FROM p_sample->'carIdx'
    OR p_sample->'driverCarIdx' IS DISTINCT FROM p_sample->'carIdx'
    OR jsonb_typeof(p_sample->'iRating') IS DISTINCT FROM 'number'
    OR jsonb_typeof(p_sample->'safetyRating') IS DISTINCT FROM 'number'
  THEN RETURN NULL; END IF;
  idx := (p_sample->>'carIdx')::numeric;
  ir := (p_sample->>'iRating')::numeric;
  sr := (p_sample->>'safetyRating')::numeric;
  IF idx NOT BETWEEN 0 AND 63 OR idx <> trunc(idx)
    OR ir NOT BETWEEN 2 AND 20000 OR ir <> trunc(ir)
    OR sr NOT BETWEEN 1 AND 4.99 OR sr <> trunc(sr,2)
  THEN RETURN NULL; END IF;

  IF p_captured_at <= captured_after THEN RETURN customer; END IF;
  UPDATE rating_sync.consent SET last_capture = p_captured_at WHERE user_id = p_owner_user_id;
  license := (p_sample->>'licenseClass') || ' ' || to_char(sr, 'FM0.00');
  -- Reuse the existing imported ownership guard. Advance only the private
  -- fence on repeats so delayed changes can't roll a newer observation back.
  UPDATE public.profiles p SET irating = ir::integer, safety_rating = license,
      rating_source = 'imported', rating_updated_at = p_captured_at
    WHERE p.user_id = p_owner_user_id AND p.iracing_id = customer::text
      AND (p.rating_updated_at IS NULL OR p.rating_updated_at < p_captured_at)
      AND (p.irating IS DISTINCT FROM ir::integer OR p.safety_rating IS DISTINCT FROM license);
  IF FOUND THEN
    INSERT INTO rating_sync.last_write VALUES (p_owner_user_id,p_captured_at)
      ON CONFLICT (user_id) DO UPDATE SET written_at = excluded.written_at;
  END IF;
  RETURN customer;
END $$;

REVOKE ALL ON FUNCTION public.get_my_rating_sync(), public.set_my_rating_sync(boolean),
  public.simhub_self_rating(uuid,uuid,timestamptz,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_rating_sync(), public.set_my_rating_sync(boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.simhub_self_rating(uuid,uuid,timestamptz,jsonb) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
