-- Removes opt-ins and ordering fences. Retains profile values and provenance.
BEGIN;
DROP TRIGGER revoke_rating_sync ON public.profiles;
DROP FUNCTION public.simhub_self_rating(uuid,uuid,timestamptz,jsonb);
DROP FUNCTION public.set_my_rating_sync(boolean);
DROP FUNCTION public.get_my_rating_sync();
DROP FUNCTION rating_sync.unlink();
DROP FUNCTION rating_sync.customer(uuid);
DROP TABLE rating_sync.consent;
DROP TABLE rating_sync.last_write;
DROP SCHEMA rating_sync;
NOTIFY pgrst, 'reload schema';
COMMIT;
