-- Destructive for private notes and tombstones only. Stop callers and retention first.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL search_path=pg_catalog,pg_temp;
DO $$
DECLARE body text:=pg_get_functiondef('pitwall_learning.fuel_worker_retention(integer)'::regprocedure);
  hook text:=E'\n PERFORM wheel_private.prune(p_limit);';
BEGIN
  IF cardinality(string_to_array(body,hook))<>2 THEN RAISE EXCEPTION 'Unexpected retention'; END IF;
  EXECUTE replace(body,hook,'');
END $$;
DROP TRIGGER wheel_source_update ON public.simhub_tyre_observations;
DROP TRIGGER wheel_source_delete ON public.simhub_tyre_observations;
DROP TRIGGER wheel_disabled ON public.simhub_devices;
DROP TRIGGER wheel_cutoff ON pitwall_learning.pit_fact_cutoff_v1;
DROP FUNCTION public.report_personal_wheel_stop(uuid,text,bigint,integer,jsonb),public.get_personal_wheel_stops(uuid);
DROP FUNCTION wheel_private.stops(uuid),wheel_private.prune(integer),wheel_private.invalidate(),wheel_private.withdraw();
DROP TABLE wheel_private.reports;
DROP FUNCTION wheel_private.rotate();
DROP TABLE wheel_private.generations;
DROP FUNCTION wheel_private.valid(jsonb),wheel_private.captured(jsonb);
DROP SCHEMA wheel_private;
NOTIFY pgrst,'reload schema';
COMMIT;
