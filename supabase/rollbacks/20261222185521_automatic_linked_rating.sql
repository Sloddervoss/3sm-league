BEGIN;
UPDATE rating_sync.consent c SET last_capture = greatest(c.last_capture, o.last_capture)
 FROM rating_sync.capture_order o WHERE c.user_id=o.user_id AND c.customer_id=o.customer_id;
DROP TRIGGER reset_rating_capture_order ON public.profiles;
DROP FUNCTION rating_sync.reset_capture_order();
DROP TABLE rating_sync.capture_order;
GRANT EXECUTE ON FUNCTION public.get_my_rating_sync(),public.set_my_rating_sync(boolean) TO authenticated;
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

NOTIFY pgrst, 'reload schema';
COMMIT;
