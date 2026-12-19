-- SAFE DISABLE. Disable the Edge flag and drain requests first. Never restore
-- the old global UNIQUE: two legitimate visits can have identical numbers.
-- Keep private history, partial keys, expiry markers, grant-aware readers
-- and shared pruning for .11 traffic. Reapply the paired forward to resume;
-- no backfill, renumbering or conversion to legacy visits is needed.
BEGIN;
SET LOCAL lock_timeout = '2s';
DROP FUNCTION IF EXISTS public.simhub_store_pit_visit_v1(text,jsonb);
DROP FUNCTION IF EXISTS public.simhub_pit_visit_grant_v1(text);
DROP FUNCTION IF EXISTS pitwall_learning.valid_pit_visit_v1(jsonb);
NOTIFY pgrst,'reload schema';
COMMIT;
