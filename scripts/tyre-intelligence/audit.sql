-- Operator-only aggregate audit. Concatenate after the common source.sql CTEs
-- up to (not including) the first psql conditional. Never expose private rows.
SELECT json_build_object(
 'windowDays',30,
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
