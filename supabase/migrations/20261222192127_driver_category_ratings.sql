-- Sports Car stays on profiles. Each other category has its own latest
-- snapshot and ordering fence; never backfill from another discipline.
BEGIN;
CREATE TABLE rating_sync.category_ratings (
  user_id uuid NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('formula_car','oval','dirt_oval','dirt_road')),
  irating integer NOT NULL CHECK (irating BETWEEN 2 AND 20000),
  safety_rating text NOT NULL CHECK (safety_rating ~ '^[ABCDR] [1-4][.][0-9]{2}$'),
  last_capture timestamptz NOT NULL,
  PRIMARY KEY (user_id, category)
);
ALTER TABLE rating_sync.category_ratings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rating_sync.category_ratings FROM PUBLIC, anon, authenticated, service_role;

-- The existing profile trigger runs on every change of iRacing identity.
CREATE OR REPLACE FUNCTION rating_sync.reset_capture_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM rating_sync.capture_order WHERE user_id = OLD.user_id;
  DELETE FROM rating_sync.category_ratings WHERE user_id = OLD.user_id;
  RETURN NEW;
END $$;

-- Use the same account and visibility filters as the public driver listing.
CREATE FUNCTION public.get_driver_category_ratings(p_user_id uuid)
RETURNS TABLE(category text, irating integer, safety_rating text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.category, r.irating, r.safety_rating
  FROM rating_sync.category_ratings r
  JOIN public.public_profiles p ON p.user_id = r.user_id
  WHERE r.user_id = p_user_id
  ORDER BY r.category
$$;
REVOKE ALL ON FUNCTION public.get_driver_category_ratings(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_driver_category_ratings(uuid) TO anon, authenticated;

-- Same service-only signature, probe and validation as .13.
CREATE OR REPLACE FUNCTION public.simhub_self_rating(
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
  customer := rating_sync.customer(p_owner_user_id);
  checked_at := clock_timestamp();
  IF customer IS NULL OR p_captured_at NOT BETWEEN checked_at - interval '90 seconds'
      AND checked_at + interval '5 seconds' THEN RETURN NULL; END IF;
  IF p_sample IS NULL THEN RETURN customer; END IF;

  IF jsonb_typeof(p_sample) <> 'object' THEN RETURN NULL; END IF;
  IF p_sample - ARRAY['userId','playerCarIdx','driverCarIdx','carIdx','category',
                      'iRating','licenseClass','safetyRating'] <> '{}'::jsonb
    OR p_sample->'userId' IS DISTINCT FROM to_jsonb(customer)
    OR coalesce(p_sample->>'category','') NOT IN ('sports_car','formula_car','oval','dirt_oval','dirt_road')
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

  license := (p_sample->>'licenseClass') || ' ' || to_char(sr, 'FM0.00');
  IF p_sample->>'category' <> 'sports_car' THEN
    -- Even an unchanged sample advances this category's fence.
    INSERT INTO rating_sync.category_ratings AS current_rating
      (user_id, category, irating, safety_rating, last_capture)
    VALUES (p_owner_user_id, p_sample->>'category', ir::integer, license, p_captured_at)
    ON CONFLICT (user_id, category) DO UPDATE SET
      irating = excluded.irating, safety_rating = excluded.safety_rating,
      last_capture = excluded.last_capture
    WHERE current_rating.last_capture < excluded.last_capture;
    RETURN customer;
  END IF;

  SELECT last_capture INTO captured_after FROM rating_sync.capture_order
    WHERE user_id = p_owner_user_id AND customer_id = customer;
  IF p_captured_at <= captured_after THEN RETURN customer; END IF;
  INSERT INTO rating_sync.capture_order(user_id, customer_id, last_capture)
    VALUES (p_owner_user_id, customer, p_captured_at)
    ON CONFLICT (user_id) DO UPDATE SET customer_id = excluded.customer_id,
      last_capture = excluded.last_capture;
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

NOTIFY pgrst, 'reload schema';
COMMIT;
