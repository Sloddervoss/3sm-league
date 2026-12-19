using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.Serialization;
using System.Security.Cryptography;
using System.Text;

namespace ThreeSM.EnduranceConnector
{
    // Immutable snapshot inside the binding-scoped outbox. Only fingerprints go
    // here, never a second copy of sidecar data. The original queues are still
    // authoritative for consent, eligibility, backoff, bytes and ACK removal.
    [DataContract]
    internal sealed class SplitSchedule
    {
        [DataMember(Order = 1)] internal string[][] Groups;
        [DataMember(Order = 2)] internal string[] PayloadTooLarge;
        [DataMember(Order = 3)] internal int Turn;

        internal bool HasPartitions => Groups.Length != 0 || PayloadTooLarge.Length != 0;

        internal bool Valid()
        {
            if (Groups == null || PayloadTooLarge == null || Turn < 0 || Turn > 2
                || Groups.Any(group => group == null || group.Length > MeasurementFramePlanner.MaxEventsPerFrame)) return false;
            var keys = new HashSet<string>();
            return Groups.SelectMany(group => group).Concat(PayloadTooLarge)
                .All(k => k != null && k.Length == 45 && "ELO".Contains(k.Substring(0, 1)) && keys.Add(k));
        }

        private static string Key(string lane, string row)
        {
            // RowJson includes the UID and revision. Lane separates even an
            // identical legacy/observation UID; a correction gets a fresh key.
            using (var hash = SHA256.Create())
                return lane + Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(row)));
        }

        private static string Legacy(OutboxEntry row) => Key(row.Series == OutboxSeries.Events ? "E" : "L", row.RowJson);
        private static string Observation(ObservationLedgerEntry row) => Key("O", row.RowJson);

        internal static SplitSchedule Advance(SplitSchedule prior, MeasurementAckReport ack,
            IList<ObservationOfferedRow> observations, IEnumerable<OutboxEntry> pending,
            IEnumerable<ObservationLedgerEntry> ledger)
        {
            var batch = ack.Batch;
            var eventCount = batch.Events.Count;
            var lapCount = batch.Laps.Count + (observations?.Count ?? 0);
            var splitEvents = eventCount > 0 && ack.Events?.OverBudget == true;
            var splitLaps = lapCount > 0 && ack.Laps?.OverBudget == true;
            var split = splitEvents || splitLaps;
            var turn = ((prior?.Turn ?? 0) + 1) % (batch.ObservationWaiting ? 3 : 2);
            if (!split && prior == null && eventCount == 0 && lapCount == 0) return null;
            var next = new SplitSchedule { Turn = turn, Groups = new string[0][], PayloadTooLarge = new string[0] };
            if (!split && (prior == null || !prior.HasPartitions))
                return next;

            var live = new HashSet<string>(pending.Select(Legacy));
            if (ledger != null) live.UnionWith(ledger.Select(Observation));
            bool Keep(string key) => live.Contains(key) || (ledger == null && key.StartsWith("O", StringComparison.Ordinal));
            var events = batch.Events.Select(Legacy).ToArray();
            var laps = batch.Laps.Select(Legacy).ToArray();
            var obs = observations == null ? new string[0] : observations.Select(o => Key("O", o.RowJson)).ToArray();
            var sent = new HashSet<string>(events.Concat(laps).Concat(obs));
            var blocked = new HashSet<string>((prior?.PayloadTooLarge ?? new string[0]).Where(Keep));
            var groups = new List<string[]>();
            var rotated = new List<string[]>();
            var fromGroup = prior != null && prior.Groups.Any(g => g.Any(sent.Contains));
            // Group selection hides ordinary observations; it must not consume their reserved turn.
            if (fromGroup) next.Turn = prior.Turn;
            foreach (var group in prior?.Groups ?? new string[0][])
            {
                if (group.Length == 0 && fromGroup) groups.Add(group);
                var rest = group.Where(k => Keep(k) && !sent.Contains(k)).ToArray();
                if (rest.Length > 0) groups.Add(rest);
                var retry = group.Where(sent.Contains).ToArray();
                if (!split && retry.Length > 0) rotated.Add(retry);
            }
            // An empty group is one turn for unsplit rows, never padding for a
            // retry. Place it before a retry that did not make progress.
            if (rotated.Count > 0 && !groups.Any(g => g.Length == 0))
                groups.Add(new string[0]);
            groups.AddRange(rotated);
            if (split)
            {
                // Never infer singleton failure from just one failing lane in a
                // larger POST. Only a matching, explicit negative receipt proves it.
                var failed = splitEvents ? ack.Events : ack.Laps;
                if (sent.Count == 1 && failed.Received == 1 && failed.Rejected.Count == 0)
                    blocked.Add(sent.Single());
                else
                {
                    // Separate lanes first; bisect a single lane. Never merge
                    // siblings. A nested rejection gets its own smaller retry
                    // before an older (possibly larger) sibling; depth is bounded.
                    var children = new List<string[]>();
                    foreach (var lane in new[] { events, laps, obs })
                    {
                        if (lane.Length == 0) continue;
                        if (lane.Length == sent.Count && lane.Length > 1)
                        {
                            children.Add(lane.Take(lane.Length / 2).ToArray());
                            children.Add(lane.Skip(lane.Length / 2).ToArray());
                        }
                        else children.Add(lane);
                    }
                    if (sent.Count > 1) groups.InsertRange(0, children);
                    else groups.AddRange(children);
                }
            }
            next.Groups = groups.ToArray();
            next.PayloadTooLarge = blocked.ToArray();
            return next;
        }

        internal OutboxBatch Select(OutboxBatch due, ref IList<ObservationLedgerEntry> observations,
            int legacyBytes, int observationBytes)
        {
            if (!HasPartitions) return due;
            // A temporarily full core is not proof of a bad row. Skip groups
            // that cannot fit this frame, without changing their queue order.
            var available = new HashSet<string>(due.Events.Concat(due.Laps)
                .Where(e => MeasurementJson.Bytes(e.RowJson) <= legacyBytes).Select(Legacy));
            if (observations != null) available.UnionWith(observations
                .Where(o => MeasurementJson.Bytes(o.RowJson) <= observationBytes).Select(Observation));
            available.ExceptWith(PayloadTooLarge);
            var ordinary = new HashSet<string>(available);
            ordinary.ExceptWith(Groups.SelectMany(g => g));
            var group = Groups.FirstOrDefault(g => g.Length == 0 ? ordinary.Count != 0 : g.Any(available.Contains));
            var allowed = group == null || group.Length == 0 ? ordinary : new HashSet<string>(group);
            if (observations != null) observations = observations.Where(o => allowed.Contains(Observation(o))).ToList();
            return new OutboxBatch { Schedule = this, Selected = true,
                Events = due.Events.FindAll(e => allowed.Contains(Legacy(e))),
                Laps = due.Laps.FindAll(e => allowed.Contains(Legacy(e))) };
        }
    }
}
