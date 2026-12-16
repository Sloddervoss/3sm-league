-- Verwijdert uitsluitend de v2-opslag (inclusief nieuwe bezoeken) en v2-code.
BEGIN;
DROP TRIGGER IF EXISTS capture_pit_loss_v2 ON public.simhub_telemetry_latest;
DROP FUNCTION IF EXISTS pitwall_learning.capture_pit_loss_v2();
DROP FUNCTION IF EXISTS public.pitwall_pit_loss_learned_v2(text,integer,text);
DROP TABLE IF EXISTS pitwall_learning.pit_loss_v2;
NOTIFY pgrst, 'reload schema';
COMMIT;
