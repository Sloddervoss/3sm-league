using System;
using System.Collections.Generic;

namespace ThreeSM.EnduranceConnector
{
    internal enum PitGateService { Unknown, DriveThrough, Stop, Partial, Repair }

    // Epoch includes transport, race, segment, grant/binding and source revision.
    // Layout includes direction and coordinate origin. Valid requires coherent live
    // racing data, permission, no caution, incident, tow or missing channels.
    internal struct PitGateTick
    {
        public DateTime Utc { get; set; }
        public string Epoch { get; set; }
        public string Driver { get; set; }
        public string Car { get; set; }
        public string Layout { get; set; }
        public string Conditions { get; set; }
        public long Sequence { get; set; }
        public int CompletedLaps { get; set; }
        public double Seconds { get; set; }
        public double Pct { get; set; }
        public bool Valid { get; set; }
        public bool OnPitRoad { get; set; }
        public bool Clean { get; set; } // additionally vetoes traffic on reference passages
        public Guid EntryUid { get; set; } // existing reservation on rising edge only
        public PitGateService Service { get; set; } // classification on falling edge, not inferred from requests
    }

    internal readonly struct PitGatePoint
    {
        internal readonly DateTime Utc;
        internal readonly double Seconds, Pct;
        internal PitGatePoint(PitGateTick tick) { Utc = tick.Utc; Seconds = tick.Seconds; Pct = tick.Pct; }
    }

    internal readonly struct PitGateBracket
    {
        internal readonly PitGatePoint Lo, Hi;
        internal PitGateBracket(PitGateTick lo, PitGateTick hi) { Lo = new PitGatePoint(lo); Hi = new PitGatePoint(hi); }
    }

    // Local supplement only. The original exit event remains authoritative even
    // when B never arrives. Never send this as another visit or as lane/stretch.
    internal sealed class PitGateResult
    {
        public Guid VisitUid;
        public PitGateBracket A, B;
        public PitGateService Service;
        public string GateVersion => "trace-grid-1";
        public bool Provisional => true; // repeated agreement is not a map
        public double APct, BPct, ABracketSeconds, BBracketSeconds, GrossSeconds, PitSegmentSeconds;
        public int ReferenceCount, PairCount;
        public double? NormalSegmentSeconds, ReferenceRangeSeconds, NetMedianSeconds;
        // Sum of crossing bracket widths, not a bound on geometry or model bias.
        public double ErrorBudgetSeconds;
    }

    internal sealed class PitGateTracker
    {
        // Grid crossings, not raw ticks: bounded independently of sampling rate and stalls.
        private const int Grid = 200, History = 12;
        private const double Drift = .002;
        private struct Crossing
        {
            public int Index, Run, Edges;
            public PitGateBracket Bracket;
            public bool Normal;
            public double Time, Width, KnownAt;
        }
        private readonly Crossing[] trace = new Crossing[Grid * History];
        private readonly Queue<Guid> recent = new Queue<Guid>();
        private readonly Queue<double>[] pairs = { new Queue<double>(), new Queue<double>() };
        private PitGateTick previous;
        private int lap, run, edges, pendingTicks;
        private double position;
        private bool frozen, open, exiting;
        private int a, b;
        private double entryLo, entryHi, exitLo, exitHi, entryTime, exitTime;
        private double anchorEntry, anchorExit;
        private Guid uid;
        private PitGateService service;
        internal bool Open => open;
        // A new baseline after a veto cannot prove the start of its lap.
        internal bool Continuous { get; private set; }

        public void Reset()
        {
            previous = default(PitGateTick);
            Continuous = false;
            open = exiting = frozen = false;
            pendingTicks = run = edges = 0;
            recent.Clear();
            foreach (var group in pairs) group.Clear();
            Array.Clear(trace, 0, trace.Length);
        }

        // Call AFTER Observe, only for an independently confirmed clean, timed lap
        // in this epoch (zero-based CompletedLaps at its start). Never pre-authorize.
        public void ConfirmLap(PitGateTick source, int number)
        {
            // Supply the original lap's context, not the current identity on a delayed callback.
            if (!Accept(source) || source.CompletedLaps != number || !SameScope(source)) return;
            if (!previous.Valid || number < 0 || number >= previous.CompletedLaps || lap - number >= History) return;
            int start = number * Grid;
            for (int i = start; i < start + Grid; i++)
            {
                ref Crossing point = ref trace[i % trace.Length];
                if (point.Index == i && point.Width > 0 && point.KnownAt == 0) point.KnownAt = previous.Seconds;
            }
        }

        private static bool Accept(PitGateTick t)
        {
            return t.Valid && t.Utc.Kind == DateTimeKind.Utc && t.Sequence >= 0 && t.Seconds >= 0 && t.Seconds <= 2147483 && t.Pct >= 0 && t.Pct < 1
                && t.CompletedLaps >= 0 && t.CompletedLaps < 1000000 && !string.IsNullOrWhiteSpace(t.Epoch)
                && !string.IsNullOrWhiteSpace(t.Driver) && !string.IsNullOrWhiteSpace(t.Car)
                && !string.IsNullOrWhiteSpace(t.Layout) && !string.IsNullOrWhiteSpace(t.Conditions);
        }

        private bool SameScope(PitGateTick t)
        {
            return t.Epoch == previous.Epoch && t.Layout == previous.Layout && t.Driver == previous.Driver
                && t.Car == previous.Car && t.Conditions == previous.Conditions;
        }

        public PitGateResult Observe(PitGateTick t)
        {
            if (!Accept(t)) { if (previous.Valid) Reset(); return null; }
            if (!previous.Valid || !SameScope(t))
            {
                Reset();
                previous = t;
                lap = t.CompletedLaps;
                position = lap + t.Pct;
                return null;
            }
            double dt = t.Seconds - previous.Seconds;
            if (t.Sequence == previous.Sequence && dt == 0 && t.Pct == previous.Pct && t.OnPitRoad == previous.OnPitRoad
                && t.CompletedLaps == previous.CompletedLaps && t.Clean == previous.Clean && t.Utc >= previous.Utc
                && t.Utc - previous.Utc <= TimeSpan.FromSeconds(1)) return null;
            bool wrap = previous.Pct > .95 && t.Pct < .05;
            if (wrap) lap++;
            double next = lap + t.Pct;
            // Permit a late counter only. Keep the actual crossing times, but do
            // not emit anything until the counter catches up within two samples.
            if (t.CompletedLaps == lap) pendingTicks = 0;
            else if (t.CompletedLaps == lap - 1 && (wrap || pendingTicks > 0)) pendingTicks++;
            else pendingTicks = 3;
            if (pendingTicks > 2 || t.Sequence <= previous.Sequence || dt <= 0 || dt > .25
                || t.Utc.Ticks / 10 <= previous.Utc.Ticks / 10 || t.Utc - previous.Utc > TimeSpan.FromSeconds(1)
                || next < position || next - position > .02 || (open && t.Seconds - entryTime > 320))
            {
                Reset();
                return null;
            }
            Continuous = true;
            bool edge = previous.OnPitRoad != t.OnPitRoad;
            if (edge) edges++;
            if (edge || !previous.Clean || !t.Clean || (!t.OnPitRoad && next == position)) run++;
            for (int i = (int)Math.Floor(position * Grid) + 1; i <= Math.Floor(next * Grid); i++)
            {
                trace[i % trace.Length] = new Crossing {
                    Index = i, Run = run, Edges = edges, Width = dt,
                    Bracket = new PitGateBracket(previous, t),
                    Normal = !edge && !t.OnPitRoad && t.Clean && previous.Clean,
                    Time = previous.Seconds + dt * ((i / (double)Grid - position) / (next - position))
                };
            }
            if (edge && t.OnPitRoad)
            {
                // A second entry before B invalidates the first, not a new stop.
                bool overlap = open;
                open = exiting = false;
                if (!overlap && t.EntryUid != Guid.Empty && !recent.Contains(t.EntryUid))
                {
                    uid = t.EntryUid;
                    recent.Enqueue(uid);
                    if (recent.Count > 64) recent.Dequeue();
                    entryTime = t.Seconds;
                    entryLo = position;
                    entryHi = next;
                    open = true;
                }
            }
            else if (edge && open)
            {
                exitTime = t.Seconds;
                exitLo = position;
                exitHi = next;
                service = t.Service;
                exiting = SelectGates();
                open = exiting;
            }
            previous = t;
            position = next;
            if (!exiting || pendingTicks != 0 || next * Grid < b) return null;
            open = exiting = false;
            return Complete();
        }

        private bool SelectGates()
        {
            if (exitTime - entryTime < 3 || exitTime - entryTime > 300 || exitLo <= entryHi) return false;
            if (!frozen)
            {
                // Round outwards and leave one full cell beyond BOTH edge brackets.
                a = (int)Math.Floor(entryLo * Grid) - 1;
                b = (int)Math.Ceiling(exitHi * Grid) + 1;
            }
            else
            {
                int offset = (int)Math.Round(entryLo - anchorEntry);
                if (anchorEntry + offset < entryLo - Drift || anchorEntry + offset > entryHi + Drift
                    || anchorExit + offset < exitLo - Drift || anchorExit + offset > exitHi + Drift) return false;
                int shift = (int)Math.Round((entryLo * Grid - a) / Grid) * Grid;
                a += shift;
                b += shift;
            }
            return a >= 0 && a < entryLo * Grid && exitHi * Grid < b && b - a < Grid;
        }

        private static bool Brackets(Crossing crossing)
        {
            double lo = crossing.Bracket.Lo.Pct, hi = crossing.Bracket.Hi.Pct;
            double gate = crossing.Index % Grid / (double)Grid;
            if (hi < lo) hi += 1;
            if (gate < lo) gate += 1;
            return lo < gate && gate <= hi && hi - lo <= .02 + 1e-12;
        }

        private PitGateResult Complete()
        {
            var first = trace[a % trace.Length];
            var last = trace[b % trace.Length];
            if (first.Index != a || last.Index != b || first.Width <= 0 || first.Time >= entryTime
                || last.Time <= exitTime || last.Edges - first.Edges != 2 || last.Time - first.Time > 600
                || !Brackets(first) || !Brackets(last)) return null;
            if (!frozen)
            {
                anchorEntry = (entryLo + entryHi) / 2;
                anchorExit = (exitLo + exitHi) / 2;
                frozen = true;
            }
            var result = new PitGateResult {
                A = first.Bracket, B = last.Bracket,
                VisitUid = uid, Service = service, APct = a % Grid / (double)Grid, BPct = b % Grid / (double)Grid,
                GrossSeconds = exitTime - entryTime, PitSegmentSeconds = last.Time - first.Time,
                ABracketSeconds = first.Width, BBracketSeconds = last.Width, ErrorBudgetSeconds = first.Width + last.Width
            };
            var references = new List<double>();
            double uncertainty = 0;
            for (int k = 1; k < History && a >= k * Grid; k++)
            {
                int start = a - k * Grid, end = b - k * Grid;
                var left = trace[start % trace.Length];
                var right = trace[end % trace.Length];
                if (left.Index != start || right.Index != end || !left.Normal || !right.Normal || left.Run != right.Run || left.KnownAt <= 0
                    || right.KnownAt <= 0 || left.KnownAt >= first.Time || right.KnownAt >= first.Time
                    || right.Time >= first.Time || right.Time <= left.Time || right.Time - left.Time > 600
                    || !Brackets(left) || !Brackets(right)) continue;
                references.Add(right.Time - left.Time);
                uncertainty = Math.Max(uncertainty, left.Width + right.Width);
            }
            result.ReferenceCount = references.Count;
            if (references.Count < 3) return result;
            references.Sort();
            result.NormalSegmentSeconds = Median(references);
            result.ReferenceRangeSeconds = references[references.Count - 1] - references[0];
            result.ErrorBudgetSeconds += uncertainty;
            if (service != PitGateService.Stop && service != PitGateService.DriveThrough) return result;
            var cohort = pairs[service == PitGateService.Stop ? 0 : 1];
            cohort.Enqueue(result.PitSegmentSeconds - result.NormalSegmentSeconds.Value);
            if (cohort.Count > History) cohort.Dequeue();
            result.PairCount = cohort.Count;
            if (cohort.Count >= 3)
            {
                var sorted = new List<double>(cohort);
                sorted.Sort();
                result.NetMedianSeconds = Median(sorted);
            }
            return result;
        }

        private static double Median(List<double> sorted)
        {
            return (sorted[(sorted.Count - 1) / 2] + sorted[sorted.Count / 2]) / 2;
        }
    }
}
