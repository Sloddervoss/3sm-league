-- Restore the previous Edge with its protected selection first. Retain all policy data.
BEGIN;
DROP FUNCTION IF EXISTS public.set_simhub_update_hold(uuid,text), public.set_simhub_update_admin(text,text),
  public.get_simhub_update_admin(), public.get_simhub_update_status();
DROP VIEW IF EXISTS public.simhub_ingest_devices;
NOTIFY pgrst, 'reload schema';
COMMIT;
