-- Private operator stream. Pipe directly to replay.mjs with psql -XqAt. Never archive stdout.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
WITH base AS MATERIALIZED (
 SELECT o.device_id,o.session_key,o.received_at,o.frame_sequence,o.driver_name,o.endurance_event_id,o.endurance_team_id,
   o.observed_at,o.lap,o.on_pit_road,o.fuel_litres,o.set_fl,o.set_fr,o.set_rl,o.set_rr,o.wear_fl,o.wear_fr,o.wear_rl,o.wear_rr,o.trigger,
   o.sets_used,o.sets_available,o.raw->'wearPercent' wear_zones,o.raw->'wearEvidenceV1' clocks,
   o.raw ? 'shadowRaceV1' race_proof,coalesce(o.raw->'shadowRaceV1', o.raw->'shadowSessionV2') proof,
   CASE WHEN o.raw ? 'shadowRaceV1' THEN 'race' ELSE o.raw#>>'{shadowSessionV2,kind}' END kind,
   a.policy_version, greatest(a.created_at,a.updated_at) since, d.owner_user_id,
   least(30,a.retention_forecast_days) prediction_days
 FROM public.simhub_tyre_observations o
 JOIN public.simhub_devices d ON d.id=o.device_id AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>now())
 JOIN pitwall_learning.account_policy a ON a.owner_user_id=d.owner_user_id AND a.capture_enabled AND a.personal_fit_enabled
 JOIN pitwall_learning.runtime_settings r ON r.id=1 AND r.capture_enabled AND r.shadow_enabled AND r.worker_enabled
 WHERE o.received_at BETWEEN now()-interval '30 days' AND now()
   AND o.received_at > now()-make_interval(days=>least(30,a.retention_source_days))
), marked AS (
 SELECT base.*,CASE WHEN (received_at>since AND proof->>'owner'=owner_user_id::text AND proof->'inCar'='true'::jsonb
    AND (kind='race' AND race_proof OR kind IN ('practice','offline testing') AND proof->'policyVersion'=to_jsonb(policy_version))
    AND proof->>'capturedAt' IS NOT NULL
    AND NOT EXISTS (SELECT FROM unnest(ARRAY['race','driver','car','track','layout','compound']) k WHERE nullif(trim(proof->>k),'') IS NULL)) THEN jsonb_build_array(kind,proof-ARRAY['capturedAt','inCar'],endurance_event_id,endurance_team_id) END binding
 FROM base WHERE (device_id,session_key) IN (SELECT device_id,session_key FROM base WHERE proof IS NOT NULL)
), boundaries AS (
 SELECT marked.*,lag(binding) OVER w IS DISTINCT FROM binding AS changed
 FROM marked WINDOW w AS (PARTITION BY device_id,session_key ORDER BY received_at,frame_sequence)
), src AS MATERIALIZED (
 SELECT boundaries.*,sum(changed::integer) OVER (PARTITION BY device_id,session_key ORDER BY received_at,frame_sequence ROWS UNBOUNDED PRECEDING) block
 FROM boundaries
), qualified AS (
 SELECT device_id,session_key,block,min(proof->>'race') sid,min(proof->>'driver') driver,min(kind) kind,min(driver_name) driver_name,
   min(received_at) first_at,max(received_at) last_at,min(since) policy_since,min(policy_version) policy_rev,
   min(prediction_days) prediction_days,min((proof-ARRAY['race','inCar','capturedAt'])::text) scope_text,
   dense_rank() OVER (ORDER BY device_id,min(kind),min((proof-ARRAY['race','inCar','capturedAt'])::text),min(policy_version)) grp
 FROM src WHERE binding IS NOT NULL AND nullif(trim(session_key),'') IS NOT NULL
 GROUP BY device_id,session_key,block
 HAVING count(DISTINCT (kind,proof-ARRAY['capturedAt','inCar'],endurance_event_id,endurance_team_id))=1
 AND count(*)=count(DISTINCT frame_sequence) AND count(*)=count(nullif(trim(driver_name),'')) AND count(DISTINCT driver_name)=1
), latest AS MATERIALIZED (SELECT device_id,max(received_at) latest_at FROM base GROUP BY device_id), batches AS (
 SELECT q.*,latest_at,identity_check.driver_uuid,dense_rank() OVER (ORDER BY q.grp, identity_check.driver_uuid) scoped,dense_rank() OVER (ORDER BY device_id,sid) session_num FROM qualified q JOIN latest USING(device_id)
 CROSS JOIN LATERAL (SELECT min(current_driver_id::text) driver_uuid FROM public.simhub_lap_summaries l
 WHERE l.device_id=q.device_id::text AND l.transport_session_id=q.session_key AND l.delivered_session_id=q.session_key
 AND l.observed_session_id=q.sid AND l.current_driver_name=q.driver_name
 AND l.started_at>=q.first_at-interval '15 seconds' AND l.ended_at<=q.last_at+interval '15 seconds'
 HAVING count(DISTINCT current_driver_id)=1) identity_check
), projected AS (
 -- Keep gaps in order. Never substitute pitEntry, a corner minimum or a previous frame.
 SELECT s.*,ARRAY(
   SELECT ARRAY(
     SELECT CASE WHEN jsonb_typeof(value)='number' AND value BETWEEN '0'::jsonb AND '100'::jsonb
                 THEN value::numeric END
     FROM (VALUES (1,corner->'l'),(2,corner->'m'),(3,corner->'r')) v(pos,value) ORDER BY pos
   ) FROM (VALUES (1,wear_zones->'fl'),(2,wear_zones->'fr'),(3,wear_zones->'rl'),(4,wear_zones->'rr')) w(wheel,corner)
   ORDER BY wheel
 ) zones,
   CASE WHEN jsonb_typeof(clocks->'epoch')='string' AND (clocks->>'epoch') COLLATE "C" ~ '^[0-9a-f]{32}$'
     AND (clocks->>'epoch') NOT IN (replace(s.device_id::text,'-',''),replace(s.owner_user_id::text,'-',''))
     AND clocks=jsonb_build_object('epoch',clocks->'epoch','zoneMs',clocks->'zoneMs','counterMs',clocks->'counterMs')
     AND CASE WHEN jsonb_typeof(clocks->'zoneMs')='array' AND jsonb_typeof(clocks->'counterMs')='array'
       THEN jsonb_array_length(clocks->'zoneMs')=12 AND jsonb_array_length(clocks->'counterMs')=4 END
   THEN CASE WHEN NOT EXISTS (
     SELECT FROM jsonb_array_elements((clocks->'zoneMs') || (clocks->'counterMs')) AS ticks(ms)
     WHERE CASE jsonb_typeof(ms)
       WHEN 'null' THEN false
       WHEN 'number' THEN ms::numeric NOT BETWEEN 1 AND 9007199254740991 OR trunc(ms::numeric)<>ms::numeric
         OR ms::numeric>floor(extract(epoch FROM (proof->>'capturedAt')::timestamptz)*1000)+25
       ELSE true END
   ) THEN clocks END END evidence
 FROM src s
)
\if :{?tyre_worker}
SELECT json_build_object('group',encode(sha256(convert_to(jsonb_build_array(device_id,scope_text,policy_rev,extract(epoch FROM policy_since),driver_uuid)::text,'UTF8')),'hex'),
 'kind',kind,'session',encode(sha256(convert_to(jsonb_build_array(device_id,sid)::text,'UTF8')),'hex'),
 'predictionDays',b.prediction_days,'current',last_at=latest_at,'car',scope_text::jsonb->'car','trackId',scope_text::jsonb->'track',
\else
SELECT json_build_object('group',b.scoped,'kind',b.kind,'session',b.session_num::text,
\endif
 'frames',(SELECT json_agg(json_build_object('seq',s.frame_sequence,'at',floor(extract(epoch FROM (s.proof->>'capturedAt')::timestamptz)*1000),
 'measured',floor(extract(epoch FROM s.observed_at)*1000),'lap',s.lap,'pit',s.on_pit_road,'fuel',s.fuel_litres,
 'sets',ARRAY[s.set_fl,s.set_fr,s.set_rl,s.set_rr],'wear',ARRAY[s.wear_fl,s.wear_fr,s.wear_rl,s.wear_rr],
 'zones',s.zones,'setsUsed',s.sets_used,'setsAvailable',s.sets_available,'evidence',s.evidence,
 'trigger',s.trigger,'received',ceil(extract(epoch FROM s.received_at)*1000),
 'confirmation',(SELECT CASE WHEN count(*)=1 THEN jsonb_build_object('answer',min(a.answer::text),'time',ceil(extract(epoch FROM min(a.answered_at))*1000)) END
   FROM public.simhub_tyre_stop_anchors a WHERE s.on_pit_road AND a.device_id=s.device_id AND a.session_key=s.session_key
   AND a.visit_first_seq=s.frame_sequence AND a.endurance_event_id IS NOT DISTINCT FROM s.endurance_event_id
   AND a.endurance_team_id IS NOT DISTINCT FROM s.endurance_team_id)) ORDER BY s.received_at,s.frame_sequence)
 FROM projected s WHERE s.device_id=b.device_id AND s.session_key=b.session_key AND s.block=b.block),
 'laps',(SELECT coalesce(json_agg(json_build_object('lap',l.lap_number,'clean',l.complete IS TRUE AND l.driver_changed IS NOT TRUE AND l.pit_lap IS NOT TRUE
 AND l.current_driver_name=b.driver_name AND l.current_driver_id IS NOT NULL AND coalesce(cardinality(l.invalid_reasons),0)=0,
 'temp',l.track_temp_c_mean,'fuel',l.fuel_start_litres,'load',l.abs_lat_accel_integral_g_seconds/nullif(l.valid_duration_seconds,0),
 'received',ceil(extract(epoch FROM l.received_at)*1000),
 'started',floor(extract(epoch FROM l.started_at)*1000),'ended',floor(extract(epoch FROM l.ended_at)*1000)) ORDER BY l.lap_number),'[]'::json)
 FROM public.simhub_lap_summaries l WHERE l.device_id=b.device_id::text AND l.transport_session_id=b.session_key AND l.delivered_session_id=b.session_key
 AND l.observed_session_id=b.sid AND l.started_at>=b.first_at-interval '15 seconds' AND l.ended_at<=b.last_at+interval '15 seconds'))
FROM batches b;
\if :{?tyre_worker}
SELECT json_build_object('startedAt',floor(extract(epoch FROM transaction_timestamp())*1000),
 'completeAt',ceil(extract(epoch FROM clock_timestamp())*1000));
\endif
ROLLBACK;