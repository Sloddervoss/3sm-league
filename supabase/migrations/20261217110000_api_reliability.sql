-- One replaceable aggregate, never a log. The RPCs alone access the table.
BEGIN;
CREATE TABLE public.api_reliability_latest (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  observed_at timestamptz NOT NULL,
  snapshot jsonb NOT NULL
);
ALTER TABLE public.api_reliability_latest ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_reliability_latest FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;

CREATE FUNCTION public.get_api_reliability() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Same live authority as admin_intelligence_v1, including NULL denial.
  IF auth.uid() IS NULL OR public.can_manage_simhub() IS NOT TRUE
    OR public.has_role(auth.uid(),'super_admin'::public.app_role) IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
  RETURN (SELECT snapshot FROM public.api_reliability_latest WHERE singleton);
END $$;
REVOKE ALL ON FUNCTION public.get_api_reliability() FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
GRANT EXECUTE ON FUNCTION public.get_api_reliability() TO authenticated;

CREATE FUNCTION public.publish_api_reliability(p_snapshot jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  fields constant text[] := ARRAY['at','lan','public','tunnel','external','replica','windows','incidents','simhub','simhubSince'];
  checks constant text[] := ARRAY['ok','ms','dnsMs','tlsMs','status','error'];
  windows constant text[] := ARRAY['days','source','samples','ok','p95Ms'];
  incidents constant text[] := ARRAY['start','end','source','cause'];
  counts constant text[] := ARRAY['endpoint','status','count'];
  utc constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,6})?(Z|\+00:00)$';
  cut timestamptz;
  item jsonb;
  key text;
BEGIN
  -- PostgREST SET ROLE or a direct service login, never a caller-supplied claim.
  IF current_setting('role') <> 'service_role' AND NOT (current_setting('role') = 'none' AND session_user = 'service_role')
  THEN RAISE insufficient_privilege; END IF;
  IF jsonb_typeof(p_snapshot) IS DISTINCT FROM 'object' OR octet_length(p_snapshot::text) > 65536
    OR NOT (p_snapshot ?& fields) OR p_snapshot - fields <> '{}'
    OR jsonb_typeof(p_snapshot->'windows') <> 'array' OR jsonb_typeof(p_snapshot->'incidents') <> 'array'
    OR jsonb_typeof(p_snapshot->'simhub') <> 'array' OR (p_snapshot->>'at' ~ utc) IS NOT TRUE
  THEN RAISE invalid_parameter_value; END IF;
  cut := (p_snapshot->>'at')::timestamptz;
  IF cut > clock_timestamp() + interval '30 seconds'
    OR jsonb_array_length(p_snapshot->'windows') > 9 OR jsonb_array_length(p_snapshot->'incidents') > 100
    OR jsonb_array_length(p_snapshot->'simhub') > 100
    OR (p_snapshot->'simhubSince' <> 'null' AND (p_snapshot->>'simhubSince' !~ utc OR (p_snapshot->>'simhubSince')::timestamptz > cut))
  THEN RAISE invalid_parameter_value; END IF;

  FOREACH key IN ARRAY ARRAY['tunnel','replica'] LOOP
    IF (p_snapshot->key)::text !~ '^(null|[0-9]{1,9})$' THEN RAISE invalid_parameter_value; END IF;
  END LOOP;
  FOREACH key IN ARRAY ARRAY['lan','public','external'] LOOP
    item := p_snapshot->key;
    CONTINUE WHEN key = 'external' AND item = 'null';
    IF jsonb_typeof(item) <> 'object' OR NOT (item ?& checks) OR item - checks <> '{}'
      OR jsonb_typeof(item->'ok') <> 'boolean' OR (item->'status')::text !~ '^(null|[1-5][0-9]{2})$'
      OR (item->'error' <> 'null' AND item->>'error' NOT IN ('dns','tls','connect','timeout','http','body','unknown'))
      OR EXISTS (SELECT FROM jsonb_each(item - ARRAY['ok','error','status'])
                 WHERE value <> 'null' AND (jsonb_typeof(value) <> 'number' OR value NOT BETWEEN '0'::jsonb AND '3600000'::jsonb))
    THEN RAISE invalid_parameter_value; END IF;
  END LOOP;

  FOR item IN SELECT value FROM jsonb_array_elements(p_snapshot->'windows') LOOP
    IF jsonb_typeof(item) <> 'object' OR NOT (item ?& windows) OR item - windows <> '{}'
      OR (item->'days')::text NOT IN ('1','7','30') OR (item->>'source' IN ('lan','public','external')) IS NOT TRUE
      OR (item->'samples')::text !~ '^[1-9][0-9]{0,8}$' OR (item->'ok')::text !~ '^[0-9]{1,9}$' OR item->'ok' > item->'samples'
      OR (item->'p95Ms' <> 'null' AND (jsonb_typeof(item->'p95Ms') <> 'number' OR item->'p95Ms' NOT BETWEEN '0'::jsonb AND '3600000'::jsonb))
    THEN RAISE invalid_parameter_value; END IF;
  END LOOP;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_snapshot->'windows') w GROUP BY w->'source',w->'days' HAVING count(*) > 1)
  THEN RAISE invalid_parameter_value; END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(p_snapshot->'incidents') LOOP
    IF jsonb_typeof(item) <> 'object' OR NOT (item ?& incidents) OR item - incidents <> '{}'
      OR (item->>'source' IN ('lan','public','external','tunnel','replica')) IS NOT TRUE
      OR jsonb_typeof(item->'cause') <> 'string' OR (item->>'cause') COLLATE "C" !~ '^[A-Za-z][A-Za-z0-9_-]{0,47}$'
      OR (item->>'start' ~ utc) IS NOT TRUE OR (item->>'start')::timestamptz > cut
      OR (item->'end' <> 'null' AND (item->>'end' !~ utc OR (item->>'end')::timestamptz NOT BETWEEN (item->>'start')::timestamptz AND cut))
    THEN RAISE invalid_parameter_value; END IF;
  END LOOP;
  FOR item IN SELECT value FROM jsonb_array_elements(p_snapshot->'simhub') LOOP
    IF jsonb_typeof(item) <> 'object' OR NOT (item ?& counts) OR item - counts <> '{}'
      OR (item->>'endpoint' IN ('simhub-control','simhub-diagnostic','simhub-ingest','simhub-ingest-v3','simhub-overlay','simhub-pair','simhub-practice','simhub-version')) IS NOT TRUE
      OR (item->'status')::text !~ '^[1-5][0-9]{2}$' OR (item->'count')::text !~ '^[0-9]{1,9}$'
    THEN RAISE invalid_parameter_value; END IF;
  END LOOP;

  INSERT INTO public.api_reliability_latest AS current_snapshot (observed_at, snapshot) VALUES (cut, p_snapshot)
  ON CONFLICT (singleton) DO UPDATE SET observed_at = excluded.observed_at, snapshot = excluded.snapshot
  WHERE excluded.observed_at > current_snapshot.observed_at;
EXCEPTION WHEN data_exception THEN RAISE invalid_parameter_value;
END $$;
REVOKE ALL ON FUNCTION public.publish_api_reliability(jsonb) FROM PUBLIC, anon, authenticated, service_role, pitwall_learning_worker;
GRANT EXECUTE ON FUNCTION public.publish_api_reliability(jsonb) TO service_role;
COMMIT;
