-- Disable capability and facts route first. Safe disable only: no loss of
-- receipts, no change to F2 writers/readers; withdrawal and retention stay on.
-- Reapply the forward migration to reopen the service RPC.
BEGIN;
SET LOCAL lock_timeout='2s';
REVOKE ALL ON FUNCTION public.simhub_store_pit_fact_v1(text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
