-- Stop matching worker first. This discards only private line shadow data.
BEGIN;
SET LOCAL ROLE supabase_admin;
SET LOCAL lock_timeout='2s';
DROP TRIGGER line_device_withdraw ON public.simhub_devices;
DROP TRIGGER line_policy_withdraw ON pitwall_learning.account_policy;
DROP FUNCTION pitwall_learning.line_withdraw();
DROP FUNCTION pitwall_learning.line_maintain();
DROP FUNCTION pitwall_learning.line_store(uuid,uuid,text,jsonb);
DROP FUNCTION pitwall_learning.line_timely(pitwall_learning.line_shadow,pitwall_learning.line_shadow,pitwall_learning.line_shadow);
DROP FUNCTION pitwall_learning.line_adjacent(jsonb,jsonb);
DROP FUNCTION pitwall_learning.line_source(uuid,uuid);
DROP FUNCTION pitwall_learning.line_frame(pitwall_learning.line_shadow);
DROP FUNCTION pitwall_learning.line_match(pitwall_learning.line_shadow);
DROP TABLE pitwall_learning.line_wait;
DROP VIEW pitwall_learning.line_current;
DROP TABLE pitwall_learning.line_cutoff;
DROP TABLE pitwall_learning.line_shadow;
COMMIT;
