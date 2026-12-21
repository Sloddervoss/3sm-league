-- Private human notes, not measurements. Requires pit_visit_v1 and pit_facts_v1.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL search_path=pg_catalog,pg_temp;
CREATE SCHEMA wheel_private;
REVOKE ALL ON SCHEMA wheel_private FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;

CREATE FUNCTION wheel_private.valid(w jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(w)='array' THEN jsonb_array_length(w)=4 AND NOT EXISTS (
    SELECT FROM jsonb_array_elements(w) e(v) WHERE v NOT IN ('"new"','"used"','"retained"','"unknown"')
  ) ELSE false END
$$;
CREATE TABLE wheel_private.reports (
  anchor_id bigint PRIMARY KEY REFERENCES public.simhub_tyre_observations(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.simhub_devices(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES pitwall_learning.account_policy(owner_user_id) ON DELETE CASCADE,
  stop_key text NOT NULL UNIQUE,
  source_key text NOT NULL,
  exit_seq bigint NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  wheels jsonb CHECK (wheels IS NULL OR (wheel_private.valid(wheels)
    AND wheels <> '["unknown","unknown","unknown","unknown"]'::jsonb)),
  reported_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE wheel_private.reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON wheel_private.reports FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;
CREATE INDEX ON wheel_private.reports(device_id);
CREATE INDEX ON wheel_private.reports(owner_id);
CREATE INDEX ON wheel_private.reports(expires_at);

-- Empty key: installation generation (also fences rollback/reinstall). Each
-- other row replaces it for one exact source snapshot, never beyond its TTL.
-- No FK: the very same frames, including their IDs, may be reinserted.
CREATE TABLE wheel_private.generations (
  source_key text PRIMARY KEY,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL
);
ALTER TABLE wheel_private.generations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON wheel_private.generations FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;
CREATE INDEX ON wheel_private.generations(expires_at);
INSERT INTO wheel_private.generations(source_key,expires_at) VALUES ('','infinity');

-- Cover all removal paths, including cascades and retention while inactive.
CREATE FUNCTION wheel_private.rotate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO wheel_private.generations(source_key,expires_at) VALUES (OLD.source_key,OLD.expires_at)
    ON CONFLICT (source_key) DO UPDATE SET generation=excluded.generation,expires_at=excluded.expires_at;
  RETURN NULL;
END $$;
CREATE TRIGGER wheel_rotate AFTER DELETE ON wheel_private.reports
 FOR EACH ROW WHEN (OLD.expires_at>clock_timestamp()) EXECUTE FUNCTION wheel_private.rotate();

-- pit_facts already advances all three fences on withdrawal, restart or re-pair.
CREATE FUNCTION wheel_private.withdraw() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_RELID='public.simhub_devices'::regclass THEN
    DELETE FROM wheel_private.reports WHERE device_id=NEW.id;
  ELSE
    DELETE FROM wheel_private.reports r WHERE NEW.runtime OR r.device_id=NEW.device_id OR r.owner_id=NEW.owner_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER wheel_cutoff AFTER INSERT OR UPDATE ON pitwall_learning.pit_fact_cutoff_v1
 FOR EACH ROW EXECUTE FUNCTION wheel_private.withdraw();
CREATE TRIGGER wheel_disabled AFTER UPDATE ON public.simhub_devices
 FOR EACH ROW WHEN (OLD.device_status IS DISTINCT FROM NEW.device_status AND NEW.device_status NOT IN ('active_binding','active_unbound'))
 EXECUTE FUNCTION wheel_private.withdraw();

-- Include both bounding road frames and every interior sample. No INSERT hook
-- on telemetry: the unique sequence constraint and gap check protect the span.
CREATE FUNCTION wheel_private.invalidate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  DELETE FROM wheel_private.reports r USING public.simhub_tyre_observations a, old_frames f
    WHERE a.id=r.anchor_id AND f.device_id=a.device_id AND f.session_key=a.session_key
      AND f.frame_sequence BETWEEN a.frame_sequence-1 AND r.exit_seq;
  RETURN NULL;
END $$;
CREATE TRIGGER wheel_source_delete AFTER DELETE ON public.simhub_tyre_observations
 REFERENCING OLD TABLE AS old_frames FOR EACH STATEMENT EXECUTE FUNCTION wheel_private.invalidate();
CREATE TRIGGER wheel_source_update AFTER UPDATE ON public.simhub_tyre_observations
 REFERENCING OLD TABLE AS old_frames FOR EACH STATEMENT EXECUTE FUNCTION wheel_private.invalidate();

-- Reject malformed transport clocks locally rather than losing all stops.
CREATE FUNCTION wheel_private.captured(raw jsonb) RETURNS timestamptz
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE stamp text:=coalesce(raw->'shadowRaceV1',raw->'shadowSessionV2')->>'capturedAt';
BEGIN
  IF stamp COLLATE "C" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,7})?(Z|[+]00:00)$'
    THEN RETURN stamp::timestamptz; END IF;
  RETURN NULL;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END $$;

-- Resolve from the device, never from a submitted session or team. The opaque
-- sessionKey binds this visit to the exact source snapshot, including row IDs.
CREATE FUNCTION wheel_private.stops(dev uuid) RETURNS TABLE (
  anchor_id bigint, transport text, anchor_seq bigint, lap integer, exit_seq bigint,
  exit_at timestamptz, expires_at timestamptz, stop_key text, source_key text)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp SET timezone='UTC' SET datestyle='ISO, YMD' AS $$
  WITH permission AS MATERIALIZED (
    SELECT g.*,clock_timestamp() at_time,
      greatest(g.updated_at,a.created_at,d.paired_at,(SELECT max(c.since_at)
        FROM pitwall_learning.pit_fact_cutoff_v1 c WHERE c.owner_id=g.owner_user_id OR c.device_id=dev OR c.runtime)) fence
    FROM pitwall_learning.pit_visit_grants g JOIN public.simhub_devices d ON d.id=g.device_id
    JOIN pitwall_learning.account_policy a ON a.owner_user_id=g.owner_user_id
    WHERE g.device_id=dev AND g.owner_user_id=auth.uid() AND g.policy_version IN (1,2)
      AND d.device_status IN ('active_unbound','active_binding') AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())
  ), frames AS (
    SELECT o.id,o.session_key,o.frame_sequence,o.on_pit_road,o.received_at,
      lag(o.on_pit_road) OVER w prev,lag(o.frame_sequence) OVER w prev_seq
    FROM permission g JOIN public.simhub_tyre_observations o ON o.device_id=g.device_id
    WHERE o.received_at>greatest(g.fence,g.at_time-interval '24 hours',g.at_time-make_interval(days=>g.retention_source_days))
      AND o.received_at<=g.at_time AND o.frame_sequence<=9007199254740991 AND btrim(o.session_key)<>''
    WINDOW w AS (PARTITION BY o.session_key ORDER BY o.frame_sequence)
  ), edges AS (
    SELECT f.*,lead(frame_sequence) OVER w next_seq,lead(on_pit_road) OVER w next_pit,
      lead(received_at) OVER w next_time
    FROM frames f WHERE prev IS DISTINCT FROM on_pit_road OR prev_seq IS DISTINCT FROM frame_sequence-1
    WINDOW w AS (PARTITION BY session_key ORDER BY frame_sequence)
  )
  SELECT e.id,e.session_key,e.frame_sequence,v.lap,e.next_seq,e.next_time,v.expiry,
    encode(sha256(convert_to(v.key||coalesce(gen.generation,installation.generation)::text,'UTF8')),'hex'),v.key
  FROM edges e CROSS JOIN permission g CROSS JOIN LATERAL (
    SELECT min(x.lap) FILTER (WHERE x.on_pit_road) lap,least(min(x.received_at),min(x.captured))+interval '24 hours' expiry,
      encode(sha256(convert_to(string_agg(x.row_hash,'' ORDER BY x.frame_sequence),'UTF8')),'hex') key
    FROM (
      SELECT o.*,coalesce(o.raw->'shadowRaceV1',o.raw->'shadowSessionV2') proof,
        encode(sha256(convert_to(to_jsonb(o)::text,'UTF8')),'hex') row_hash,
        lag(o.received_at) OVER w prior_time,lag(o.session_time_seconds) OVER w prior_sim,
        wheel_private.captured(o.raw) captured,lag(wheel_private.captured(o.raw)) OVER w prior_capture,
        lag(o.observed_at) OVER w prior_measure,lag(o.lap) OVER w prior_lap
      FROM public.simhub_tyre_observations o WHERE o.device_id=dev AND o.session_key=e.session_key
        AND o.frame_sequence BETWEEN e.frame_sequence-1 AND e.next_seq
      WINDOW w AS (ORDER BY o.frame_sequence)
    ) x
    HAVING count(*)=e.next_seq-e.frame_sequence+2
      AND count(DISTINCT (x.proof-'capturedAt',x.raw#>'{wearEvidenceV1,epoch}',x.driver_name,x.endurance_event_id,x.endurance_team_id,x.connector_id))=1
      AND bool_and((x.on_pit_road=(x.frame_sequence BETWEEN e.frame_sequence AND e.next_seq-1)
        AND x.received_at>g.fence AND x.received_at>g.at_time-interval '24 hours' AND x.received_at<=g.at_time
        AND (x.prior_time IS NULL OR x.received_at>=x.prior_time)
        AND x.captured>greatest(g.fence,g.at_time-interval '24 hours') AND x.captured<=x.received_at+interval '1 second'
        AND (x.prior_capture IS NULL OR (x.captured>x.prior_capture AND x.captured<=x.prior_capture+interval '15 seconds'))
        AND x.session_time_seconds>=0 AND (x.prior_sim IS NULL OR (x.session_time_seconds>x.prior_sim
          AND x.session_time_seconds<=x.prior_sim+15))
        AND (x.lap IS NULL OR x.prior_lap IS NULL OR x.lap>=x.prior_lap)
        AND (x.prior_measure IS NULL OR x.observed_at>=x.prior_measure) AND x.observed_at<=x.captured+interval '25 milliseconds'
        AND x.observed_at IS NOT NULL AND isfinite(x.observed_at) AND btrim(x.driver_name)<>''
        AND x.proof->>'owner'=g.owner_user_id::text AND x.proof->'inCar'='true'::jsonb
        AND ((x.raw ? 'shadowRaceV1') <> (x.raw ? 'shadowSessionV2'))
        AND (x.raw ? 'shadowRaceV1' OR (x.proof->>'kind' IN ('practice','offline testing')
          AND x.proof->'policyVersion'=to_jsonb(g.policy_version)))
        AND NOT EXISTS (SELECT FROM unnest(ARRAY['race','driver','car','track','layout','compound','capturedAt']) k
          WHERE nullif(btrim(x.proof->>k),'') IS NULL)) IS TRUE)
  ) v
  JOIN wheel_private.generations installation ON installation.source_key=''
  LEFT JOIN wheel_private.generations gen ON gen.source_key=v.key
  WHERE e.on_pit_road AND e.prev IS FALSE AND e.prev_seq=e.frame_sequence-1 AND e.next_pit IS FALSE
    AND e.next_seq-e.frame_sequence BETWEEN 2 AND 600
  ORDER BY e.next_time DESC,e.id DESC LIMIT 5
$$;

CREATE FUNCTION public.get_personal_wheel_stops(p_device_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL OR auth.role() IS DISTINCT FROM 'authenticated'
    OR NOT EXISTS (SELECT FROM pitwall_learning.pit_visit_grants WHERE device_id=p_device_id AND owner_user_id=auth.uid())
    THEN RETURN '{"stops":[]}'; END IF;
  RETURN (SELECT jsonb_build_object('stops',coalesce(jsonb_agg(jsonb_build_object(
    'sessionKey',s.stop_key,'anchorSeq',s.anchor_seq,'lap',s.lap,
    'exitAt',to_char(s.exit_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'revision',coalesce(r.revision,0),'wheels',r.wheels) ORDER BY s.exit_at DESC,s.anchor_id DESC),'[]'))
    FROM wheel_private.stops(p_device_id) s LEFT JOIN wheel_private.reports r
      ON r.anchor_id=s.anchor_id AND r.stop_key=s.stop_key AND r.owner_id=auth.uid() AND r.expires_at>clock_timestamp());
END $$;

CREATE FUNCTION public.report_personal_wheel_stop(p_device_id uuid,p_session_key text,p_anchor_seq bigint,
  p_expected_revision integer,p_wheels jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='1s' AS $$
DECLARE
  uid uuid:=auth.uid(); s record; r wheel_private.reports%ROWTYPE;
  denied constant jsonb:='{"ok":false}'; w jsonb; rev integer;
BEGIN
  IF uid IS NULL OR auth.role() IS DISTINCT FROM 'authenticated' OR p_expected_revision IS NULL
    OR p_expected_revision<0 OR NOT wheel_private.valid(p_wheels) OR length(p_session_key) IS DISTINCT FROM 64
    THEN RETURN denied; END IF;
  PERFORM FROM pitwall_learning.pit_visit_grants WHERE device_id=p_device_id AND owner_user_id=uid FOR SHARE;
  IF NOT FOUND THEN RETURN denied; END IF;
  SELECT * INTO s FROM wheel_private.stops(p_device_id) WHERE stop_key=p_session_key AND anchor_seq=p_anchor_seq;
  IF NOT FOUND THEN RETURN denied; END IF;
  -- Serialize even the first write. Lock in sequence order and recheck after waiting.
  PERFORM FROM public.simhub_tyre_observations WHERE device_id=p_device_id AND session_key=s.transport
    AND frame_sequence BETWEEN s.anchor_seq-1 AND s.exit_seq ORDER BY frame_sequence FOR NO KEY UPDATE;
  -- A concurrent deletion can rotate the generation while we wait on the report.
  SELECT * INTO r FROM wheel_private.reports WHERE anchor_id=s.anchor_id FOR UPDATE;
  IF NOT EXISTS (SELECT FROM wheel_private.stops(p_device_id) WHERE stop_key=p_session_key AND anchor_id=s.anchor_id)
    THEN RETURN denied; END IF;
  w:=nullif(p_wheels,'["unknown","unknown","unknown","unknown"]'::jsonb);
  IF r.anchor_id IS NOT NULL THEN
    IF r.owner_id<>uid OR r.stop_key<>s.stop_key OR r.expires_at<=clock_timestamp() THEN RETURN denied; END IF;
    IF r.wheels IS NOT DISTINCT FROM w AND p_expected_revision IN (r.revision,r.revision-1) THEN
      RETURN jsonb_build_object('ok',true,'revision',r.revision);
    END IF;
    IF p_expected_revision<>r.revision OR r.revision=2147483647 THEN RETURN denied; END IF;
    UPDATE wheel_private.reports SET wheels=w,revision=revision+1,reported_at=clock_timestamp()
      WHERE anchor_id=s.anchor_id RETURNING revision INTO rev;
  ELSE
    IF p_expected_revision<>0 THEN RETURN denied; END IF;
    INSERT INTO wheel_private.reports(anchor_id,device_id,owner_id,stop_key,source_key,exit_seq,revision,wheels,reported_at,expires_at)
      VALUES(s.anchor_id,p_device_id,uid,s.stop_key,s.source_key,s.exit_seq,1,w,clock_timestamp(),s.expires_at) RETURNING revision INTO rev;
  END IF;
  RETURN jsonb_build_object('ok',true,'revision',rev);
EXCEPTION WHEN lock_not_available OR unique_violation THEN RETURN denied;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wheel_private FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;
REVOKE ALL ON FUNCTION public.get_personal_wheel_stops(uuid),public.report_personal_wheel_stop(uuid,text,bigint,integer,jsonb)
 FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;
-- Revoke grants inherited via installation-specific default ACLs as well.
DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT p.oid::regprocedure fn,a.grantee::regrole grantee_role
    FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
    WHERE p.oid IN ('public.get_personal_wheel_stops(uuid)'::regprocedure,
        'public.report_personal_wheel_stop(uuid,text,bigint,integer,jsonb)'::regprocedure)
      AND a.grantee<>p.proowner AND a.grantee<>0 LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s',item.fn,item.grantee_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.get_personal_wheel_stops(uuid),public.report_personal_wheel_stop(uuid,text,bigint,integer,jsonb)
 TO authenticated;

-- Existing bounded maintenance, not a training input. No new grants to workers.
CREATE FUNCTION wheel_private.prune(n integer) RETURNS void LANGUAGE sql SET search_path=pg_catalog,pg_temp AS $$
  DELETE FROM wheel_private.reports WHERE anchor_id IN (
    SELECT r.anchor_id FROM wheel_private.reports r WHERE r.expires_at<=statement_timestamp()
      OR NOT EXISTS (SELECT FROM pitwall_learning.pit_visit_grants g WHERE g.owner_user_id=r.owner_id AND g.device_id=r.device_id)
    ORDER BY r.expires_at LIMIT n FOR UPDATE SKIP LOCKED);
  DELETE FROM wheel_private.generations WHERE source_key IN (
    SELECT g.source_key FROM wheel_private.generations g WHERE g.expires_at<=statement_timestamp()
    ORDER BY g.expires_at LIMIT n FOR UPDATE SKIP LOCKED)
$$;
REVOKE ALL ON FUNCTION wheel_private.prune(integer) FROM PUBLIC,anon,authenticated,service_role,pitwall_learning_worker;
DO $$
DECLARE body text:=pg_get_functiondef('pitwall_learning.fuel_worker_retention(integer)'::regprocedure);
  hook text:='PERFORM pitwall_learning.prune_pit_facts_v1(p_limit);';
BEGIN
  IF cardinality(string_to_array(body,hook))<>2 OR position('Not a learning worker' IN body)=0
    OR NOT EXISTS (SELECT FROM pg_proc WHERE oid='pitwall_learning.fuel_worker_retention(integer)'::regprocedure
      AND prosecdef AND (proowner=current_user::regrole OR (SELECT rolsuper FROM pg_roles WHERE oid=proowner))) THEN RAISE EXCEPTION 'Unexpected retention'; END IF;
  EXECUTE replace(body,hook,hook||E'\n PERFORM wheel_private.prune(p_limit);');
END $$;
NOTIFY pgrst,'reload schema';
COMMIT;
