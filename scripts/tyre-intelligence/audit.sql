-- Operator-only aggregate audit. Concatenate after the common source.sql CTEs
-- up to (not including) the first psql conditional. Never expose private rows.
-- Diagnostic candidates only, never training data. Even stale readings, conflicting
-- counters and late answers can count. A drop requires two complete zone masks;
-- this does not establish clock continuity, a service or a usable interval.
, ordered_frames AS (
 SELECT s.*,lag(on_pit_road) OVER w prev_pit,lag(s.received_at) OVER w prev_received,
   lag(ARRAY[set_fl,set_fr,set_rl,set_rr]) OVER w prev_sets,
   lag(lap) OVER w prev_lap,lag(zones) OVER w prev_zones,
   floor(extract(epoch FROM observed_at)*1000) -
     floor(extract(epoch FROM (proof->>'capturedAt')::timestamptz)*1000) skew_ms,
   EXISTS (SELECT FROM public.simhub_tyre_stop_anchors a WHERE s.on_pit_road
     AND a.device_id=s.device_id AND a.session_key=s.session_key AND a.visit_first_seq=s.frame_sequence
     AND a.endurance_event_id IS NOT DISTINCT FROM s.endurance_event_id
     AND a.endurance_team_id IS NOT DISTINCT FROM s.endurance_team_id) confirmed
 FROM projected s JOIN batches USING(device_id,session_key,block)
 WINDOW w AS (PARTITION BY device_id,session_key,block ORDER BY s.received_at,s.frame_sequence)
), paths AS (
 SELECT *,prev_pit AND NOT on_pit_road exited,
   NOT prev_pit AND NOT on_pit_road AND EXISTS (
     SELECT FROM generate_series(1,4) wheel
     WHERE num_nonnulls(zones[wheel][1],zones[wheel][2],zones[wheel][3],
                        prev_zones[wheel][1],prev_zones[wheel][2],prev_zones[wheel][3])=6
       AND least(prev_zones[wheel][1],prev_zones[wheel][2],prev_zones[wheel][3])
         - least(zones[wheel][1],zones[wheel][2],zones[wheel][3])>0.05
   ) road_drop
 FROM ordered_frames
), opportunities AS (
 SELECT kind,device_id,session_key,block,
   count(*) FILTER (WHERE exited) exits,
   count(*) FILTER (WHERE exited AND received_at-prev_received>interval '5 seconds') delayed,
   count(*) FILTER (WHERE exited AND lap<>prev_lap) crossed,
   count(*) FILTER (WHERE skew_ms>0 AND (trigger IS DISTINCT FROM 'sim_refresh' OR skew_ms>25)) future,
   count(*) FILTER (WHERE confirmed) answers,
   count(*) FILTER (WHERE (on_pit_road OR prev_pit) AND
     ((prev_sets[1]>0 AND set_fl=prev_sets[1]+1) OR (prev_sets[2]>0 AND set_fr=prev_sets[2]+1)
      OR (prev_sets[3]>0 AND set_rl=prev_sets[3]+1) OR (prev_sets[4]>0 AND set_rr=prev_sets[4]+1))) automatic,
   count(*) FILTER (WHERE road_drop) drops
 FROM paths GROUP BY kind,device_id,session_key,block
)
SELECT json_build_object(
 'windowDays',30,
 'opportunitiesByKind',coalesce((SELECT json_agg(json_build_object(
   'kind',kind,'exits',exits,'exitGapOver5s',delayed,'exitLapChanged',crossed,
   'futureMeasurements',future,'linkedAnswers',answers,'positivePitIncrementFrames',automatic,
   'roadDropFrames',drops,'blocksWithTwoPotentialAnchors',pairs) ORDER BY kind)
 FROM (SELECT kind,sum(exits) exits,sum(delayed) delayed,sum(crossed) crossed,sum(future) future,
   sum(answers) answers,sum(automatic) automatic,sum(drops) drops,
   count(*) FILTER (WHERE answers+automatic+drops>=2) pairs
 FROM opportunities GROUP BY kind) potential),'[]'::json),
 'policyScopeRows',(SELECT count(*) FROM base),
 'withoutProof',(SELECT count(*) FROM base WHERE proof IS NULL),
 'unboundProof',(SELECT count(*) FROM marked WHERE proof IS NOT NULL AND binding IS NULL),
 'boundRows',(SELECT count(*) FROM marked WHERE binding IS NOT NULL),
 'qualifiedBlocks',(SELECT count(*) FROM qualified),
 -- This is a name/time/session match with one distinct resolved lap UUID.
 -- It does not assert equality with the connector's separate proof.driver ID.
 'nameMatchedSingleLapUuidBlocks',(SELECT count(*) FROM batches),
 'contexts',coalesce((SELECT json_agg(json_build_object(
   'kind',category,'boundRows',n,'distinctSnapshotTimes',snapshots,
   'anyCornerAboveOne',above_one,'missingCounters',missing,
   'nameMatchedSingleLapUuidBlocks',(SELECT count(*) FROM batches WHERE kind=category)
 ) ORDER BY category) FROM (
 SELECT kind category,count(*) n,
 count(DISTINCT (device_id,session_key,observed_at)) FILTER (WHERE observed_at IS NOT NULL) snapshots,
 count(*) FILTER (WHERE greatest(set_fl,set_fr,set_rl,set_rr)>1) above_one,
 count(*) FILTER (WHERE num_nonnulls(set_fl,set_fr,set_rl,set_rr)<4) missing
 FROM marked WHERE binding IS NOT NULL GROUP BY kind
 ) totals),'[]'::json));
ROLLBACK;
