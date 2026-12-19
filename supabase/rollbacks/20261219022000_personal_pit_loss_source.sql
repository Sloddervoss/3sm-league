-- Preserve existing owner, signature and ACL; abort on drift.
BEGIN;
SET LOCAL lock_timeout = '2s';
DO $check$
BEGIN
  IF md5(pg_get_functiondef('public.simhub_pace_identity_fill_v1(jsonb,jsonb)'::regprocedure))
     IS DISTINCT FROM '9b13a7097050a8eba0f6a4389aa59580' THEN
    RAISE EXCEPTION 'Unexpected PACE identity helper; review pit visit provenance';
  END IF;
END $check$;

CREATE OR REPLACE FUNCTION public.simhub_pace_identity_fill_v1(p_new_v3 jsonb, p_previous_v3 jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $fill$
DECLARE
  v_new jsonb := p_new_v3;
  v_old_track text;
  v_new_track text;
  v_old_car text;
  v_new_car text;
BEGIN
  IF p_new_v3 IS NULL OR jsonb_typeof(p_new_v3) IS DISTINCT FROM 'object'
     OR p_previous_v3 IS NULL OR jsonb_typeof(p_previous_v3) IS DISTINCT FROM 'object' THEN
    RETURN p_new_v3;
  END IF;
  -- Een aanwezig maar niet-object identity-blok is malformed; laat het frame
  -- ongemoeid in plaats van er een object aan vast te plakken.
  IF p_new_v3 ? 'identity' AND jsonb_typeof(p_new_v3 -> 'identity') IS DISTINCT FROM 'object' THEN
    RETURN p_new_v3;
  END IF;
  v_old_track := p_previous_v3 #>> '{identity,trackId}';
  v_new_track := p_new_v3 #>> '{identity,trackId}';
  v_old_car := p_previous_v3 #>> '{identity,carId}';
  v_new_car := p_new_v3 #>> '{identity,carId}';
  IF v_new_track IS NULL AND v_old_track IS NOT NULL THEN
    v_new := jsonb_set(v_new, '{identity}',
      coalesce(v_new -> 'identity', '{}'::jsonb) || jsonb_build_object('trackId',
        CASE WHEN v_old_track ~ '^[0-9]+$' THEN to_jsonb(v_old_track::bigint) ELSE to_jsonb(v_old_track) END), true);
  END IF;
  IF v_new_car IS NULL AND v_old_car IS NOT NULL THEN
    v_new := jsonb_set(v_new, '{identity}',
      coalesce(v_new -> 'identity', '{}'::jsonb) || jsonb_build_object('carId', v_old_car), true);
  END IF;
  RETURN v_new;
END;
$fill$;
COMMIT;
