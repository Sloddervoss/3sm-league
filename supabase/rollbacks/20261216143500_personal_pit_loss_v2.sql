-- Eerst de nieuwe producent stoppen: herstel van v1 laat weer stretches toe.
BEGIN;
-- Herstel de RPC's uit 20261125101500, niet de keuzes van gebruikers.
CREATE OR REPLACE FUNCTION public.pitwall_set_pooling(p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pitwall_learning', 'pg_temp'
AS $fn$
DECLARE
  v_owner uuid := auth.uid();
  v_value boolean;
BEGIN
  IF v_owner IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'unauthenticated');
  END IF;
  IF p_enabled IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'missing_value');
  END IF;

  UPDATE pitwall_learning.account_policy
     SET pooling_enabled = p_enabled,
         updated_by = v_owner
   WHERE owner_user_id = v_owner
  RETURNING pooling_enabled INTO v_value;

  IF v_value IS NULL THEN
    INSERT INTO pitwall_learning.account_policy (owner_user_id, pooling_enabled, updated_by)
    VALUES (v_owner, p_enabled, v_owner)
    ON CONFLICT (owner_user_id) DO UPDATE
      SET pooling_enabled = EXCLUDED.pooling_enabled, updated_by = EXCLUDED.updated_by
    RETURNING pooling_enabled INTO v_value;
  END IF;

  RETURN jsonb_build_object('ok', true, 'poolingEnabled', v_value);
END
$fn$;

CREATE OR REPLACE FUNCTION public.pitwall_pooling_state()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pitwall_learning', 'pg_temp'
AS $fn$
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
    'poolingEnabled', coalesce(v_value, true));
END
$fn$;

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
