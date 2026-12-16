-- Only the caller's own UUID, on the very frame selected by latest_v3.
-- Pin pg_get_functiondef from 20261110231000 (including the access/run guards).
DO $migration$
DECLARE
  rpc constant regprocedure := 'public.get_pitwall_data(uuid,uuid)'::regprocedure;
  ddl constant text := pg_get_functiondef(rpc);
  original constant text := 'a0b6a09a7771c3b4ac1fdbde76d9db191b8faa89500a117399d048460a3bab05';
  projected constant text := '96828e451f51d70e0ea683b1700fad6e66b8d3e144553a1900280f2a650e7be6';
  current_hash constant text := encode(sha256(convert_to(ddl, 'UTF8')), 'hex');
BEGIN
  IF current_hash = projected THEN RETURN; END IF;
  IF current_hash IS DISTINCT FROM original THEN
    RAISE EXCEPTION 'get_pitwall_data definition drift';
  END IF;

  EXECUTE replace(ddl, 'stl.telemetry,', $frame$stl.telemetry,
            CASE WHEN stl.owner_user_id = auth.uid() THEN stl.owner_user_id ELSE NULL END AS owner_user_id,$frame$);
  IF encode(sha256(convert_to(pg_get_functiondef(rpc), 'UTF8')), 'hex') IS DISTINCT FROM projected THEN
    RAISE EXCEPTION 'get_pitwall_data projection mismatch';
  END IF;
END;
$migration$;