-- Disable capability and facts route first. Safe disable only: no loss of
-- receipts, no change to F2 writers/readers; fact-only cutoffs, withdrawal
-- and retention stay on, including withdrawals while the endpoint is off.
-- Reapply the forward migration to reopen the service RPC.
BEGIN;
SET LOCAL lock_timeout='2s';
REVOKE ALL ON FUNCTION public.simhub_store_pit_fact_v1(text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
-- Do not retain the obsolete shared epoch trigger on a repeated disable.
DROP TRIGGER IF EXISTS pit_fact_epoch_v1 ON pitwall_learning.account_policy;
DROP FUNCTION IF EXISTS pitwall_learning.pit_fact_epoch_v1();
-- Only the matching forward migration is safe to disable in place.
DO $$ BEGIN
  IF to_regclass('pitwall_learning.pit_fact_cutoff_v1') IS NULL THEN
    RAISE EXCEPTION 'Apply the isolated pit facts migration before safe disable';
  END IF;
END $$;
NOTIFY pgrst,'reload schema';
COMMIT;
