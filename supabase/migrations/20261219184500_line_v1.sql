-- Apply transactionally before Edge advertises lineV1; enable only after
-- the separate fuel source guard. Readiness is schema support, NOT consent.
-- Both batch and row fallback call row_disposition. Keep the existing device,
-- observation switch and capture policy checks. They hash and project the raw
-- observation (including lineV1) on INSERT and UPDATE; no historical rewrite.
DO $$ BEGIN
  IF to_regprocedure('public.simhub_observation_v1_baseline_valid(jsonb)') IS NULL
     OR to_regprocedure('public.simhub_lap_row_hash_v2(public.simhub_lap_summaries)') IS NULL
     OR to_regclass('pitwall_learning.source_revisions') IS NULL THEN
    RAISE EXCEPTION 'observation v2 capture and learning revisions required';
  END IF;
END $$;

-- Preserve the exact prior functions, owners and ACLs for rollback. The
-- PL/pgSQL disposition resolves the validator by its original name.
ALTER FUNCTION public.simhub_observation_v1_valid(jsonb) RENAME TO simhub_observation_pre_line_valid;
ALTER FUNCTION public.simhub_observation_row_disposition(jsonb,uuid) RENAME TO simhub_observation_pre_line_disposition;

CREATE FUNCTION public.simhub_observation_v1_valid(p jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  b jsonb;
  k text;
  duration_ms integer;
  required_keys constant text[] := ARRAY['sessionType','startMs','endMs','startGapMs','endGapMs','regime'];
BEGIN
  IF NOT (p ? 'lineV1') THEN
    RETURN public.simhub_observation_pre_line_valid(p);
  END IF;
  IF p->'version' IS DISTINCT FROM '2'::jsonb OR pg_column_size(p) > 4096
     OR public.simhub_observation_pre_line_valid(p - 'lineV1') IS NOT TRUE THEN
    RETURN false;
  END IF;
  b := p->'lineV1';
  IF jsonb_typeof(b) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF NOT (b ?& required_keys) OR b - required_keys - ARRAY['startMl','endMl','coastMs'] <> '{}'::jsonb
     OR jsonb_typeof(b->'sessionType') IS DISTINCT FROM 'string'
     OR b->>'sessionType' NOT IN ('Race','Practice','Offline Testing')
     OR jsonb_typeof(b->'regime') IS DISTINCT FROM 'string'
     OR b->>'regime' NOT IN ('free','traffic','caution','unknown')
     OR (b ? 'startMl') <> (b ? 'endMl') THEN RETURN false; END IF;

  -- No rounding, string coercion or NULL-as-absent. Bound before int casts.
  FOREACH k IN ARRAY ARRAY['startMs','endMs','startGapMs','endGapMs','startMl','endMl','coastMs'] LOOP
    IF b ? k THEN
      IF jsonb_typeof(b->k) IS DISTINCT FROM 'number' OR b->>k !~ '^[0-9]{1,10}$'
         OR b->k > '2147483647'::jsonb THEN RETURN false; END IF;
    END IF;
  END LOOP;
  duration_ms := (b->>'endMs')::integer - (b->>'startMs')::integer;
  RETURN duration_ms BETWEEN 1000 AND 1800000
    AND (b->>'startGapMs')::integer BETWEEN 1 AND 250
    AND (b->>'endGapMs')::integer BETWEEN 1 AND 250
    AND (NOT (b ? 'coastMs') OR (b->>'coastMs')::integer <= duration_ms)
    AND (NOT (b ? 'startMl') OR (
      (b->>'startMl')::integer <= 250000 AND (b->>'endMl')::integer <= 250000
      AND (b->>'startMl')::integer - (b->>'endMl')::integer BETWEEN 200 AND 15000));
END $$;

-- A misplaced block must not silently become a legacy lap.
CREATE FUNCTION public.simhub_observation_row_disposition(p_row jsonb, p_device_id uuid)
RETURNS text LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$ BEGIN
  IF p_row ? 'lineV1' THEN RETURN 'observation_invalid'; END IF;
  RETURN public.simhub_observation_pre_line_disposition(p_row,p_device_id);
END $$;

CREATE FUNCTION public.simhub_line_v1_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp
AS $$ SELECT true $$;

ALTER FUNCTION public.simhub_observation_v1_valid(jsonb) OWNER TO supabase_admin;
ALTER FUNCTION public.simhub_observation_row_disposition(jsonb,uuid) OWNER TO supabase_admin;
ALTER FUNCTION public.simhub_line_v1_ready() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.simhub_observation_v1_valid(jsonb),
  public.simhub_observation_row_disposition(jsonb,uuid),public.simhub_line_v1_ready()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.simhub_observation_v1_valid(jsonb),
  public.simhub_observation_row_disposition(jsonb,uuid),public.simhub_line_v1_ready()
  TO service_role;
