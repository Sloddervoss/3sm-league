-- Eerst de nieuwe producent stoppen: herstel van v1 laat weer stretches toe.
BEGIN;
DROP TRIGGER IF EXISTS capture_pit_loss_v2 ON public.simhub_telemetry_latest;
DROP FUNCTION IF EXISTS pitwall_learning.capture_pit_loss_v2();
DROP FUNCTION IF EXISTS public.pitwall_pit_loss_learned_v2(text,integer,text);
DROP TABLE IF EXISTS pitwall_learning.pit_loss_v2;
DO $restore$
DECLARE fn regprocedure; body text; target text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['pitwall_learning.circuit_pit_loss(text,text)'::regprocedure,
    'public.pitwall_pit_loss_learned_v1(text,text,text)'::regprocedure,
    to_regprocedure('public.pitwall_pit_loss_v1(text,text,text)')] LOOP
    CONTINUE WHEN fn IS NULL;
    body := pg_get_functiondef(fn);
    target := CASE WHEN fn = 'pitwall_learning.circuit_pit_loss(text,text)'::regprocedure
      THEN 'FROM pitwall_learning.pooled_pit_visits' ELSE 'FROM pitwall_learning.eligible_pit_visits' END;
    IF cardinality(string_to_array(body,target)) <> 2 THEN
      RAISE EXCEPTION 'Unexpected legacy pit reader: %', fn;
    END IF;
    EXECUTE replace(body,target,'FROM pitwall_learning.pit_visits');
  END LOOP;
END $restore$;
DROP VIEW pitwall_learning.pooled_pit_visits;
DROP VIEW pitwall_learning.eligible_pit_visits;
CREATE OR REPLACE TRIGGER capture_pit_visits AFTER INSERT OR UPDATE OF v3_normalized ON public.simhub_telemetry_latest
  FOR EACH ROW EXECUTE FUNCTION pitwall_learning.capture_pit_visits();
DROP TRIGGER guard_legacy_pit_visit ON pitwall_learning.pit_visits;
DROP FUNCTION pitwall_learning.guard_legacy_pit_visit();
DROP VIEW pitwall_learning.pit_visit_grants;
ALTER TABLE pitwall_learning.pit_visits DROP COLUMN capture_policy_version, DROP COLUMN pool_at_capture;
NOTIFY pgrst, 'reload schema';
COMMIT;
