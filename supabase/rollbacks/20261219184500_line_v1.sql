-- Disable advertising first, drain in-flight laps, then run in one transaction.
-- Keep the fuel guard while any retained line evidence can reach a fitter.
-- No changes to raw rows, hashes, revisions, jobs, or account policy.
DO $$ BEGIN
  IF to_regprocedure('public.simhub_observation_pre_line_valid(jsonb)') IS NULL
     OR to_regprocedure('public.simhub_observation_pre_line_disposition(jsonb,uuid)') IS NULL THEN
    RAISE EXCEPTION 'lineV1 preimages required';
  END IF;
END $$;
DROP FUNCTION public.simhub_line_v1_ready();
DROP FUNCTION public.simhub_observation_row_disposition(jsonb,uuid);
DROP FUNCTION public.simhub_observation_v1_valid(jsonb);
ALTER FUNCTION public.simhub_observation_pre_line_valid(jsonb) RENAME TO simhub_observation_v1_valid;
ALTER FUNCTION public.simhub_observation_pre_line_disposition(jsonb,uuid) RENAME TO simhub_observation_row_disposition;
