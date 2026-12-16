-- Removes only the dashboard and its ephemeral summary. No source evidence lost.
BEGIN;
DROP FUNCTION public.admin_intelligence_v1();
DROP FUNCTION pitwall_learning.replace_intelligence_v1(jsonb);
DROP TRIGGER fence_intelligence_v1 ON public.simhub_devices;
DROP TRIGGER fence_intelligence_v1 ON pitwall_learning.account_policy;
DROP TRIGGER fence_intelligence_v1 ON pitwall_learning.runtime_settings;
DROP TRIGGER invalidate_intelligence_v1 ON public.simhub_devices;
DROP TRIGGER invalidate_intelligence_v1 ON pitwall_learning.account_policy;
DROP TRIGGER invalidate_intelligence_v1 ON pitwall_learning.runtime_settings;
DROP TRIGGER truncate_intelligence_v1 ON public.simhub_devices;
DROP TRIGGER truncate_intelligence_v1 ON pitwall_learning.account_policy;
DROP TRIGGER truncate_intelligence_v1 ON pitwall_learning.runtime_settings;
DROP FUNCTION pitwall_learning.invalidate_intelligence_v1();
DROP TABLE pitwall_learning.intelligence_v1;
COMMIT;
