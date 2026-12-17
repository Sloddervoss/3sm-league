-- Discards only the replaceable latest aggregate. Stop the publisher first.
BEGIN;
DROP FUNCTION IF EXISTS public.publish_api_reliability(jsonb);
DROP FUNCTION IF EXISTS public.get_api_reliability();
DROP TABLE IF EXISTS public.api_reliability_latest;
COMMIT;
