using System;
using System.Collections.Generic;
using ThreeSM.EnduranceConnector;

internal static class PitGateTrackerTests
{
    // Uniform road speed; inside the lane a slower traversal and ten seconds stopped.
    // The switches move independently of the physical path. No gates supplied.
    private static List<PitGateResult> Drive(bool wrap, int prior, int[] delays, string fault = "")
    {
        var tracker = new PitGateTracker();
        var results = new List<PitGateResult>();
        double time = 0;
        long sequence = 0;
        var uid = Guid.NewGuid();
        int lastLap = -1;
        int lastPositionLap = -1;
        PitGateTick previous = default, late = default;
        for (int lap = 0; lap < prior + delays.Length; lap++)
        {
            bool pit = lap >= prior;
            int delay = pit ? delays[lap - prior] : 0;
            if (fault != "duplicate") uid = Guid.NewGuid();
            int standing = fault == "through" ? 0 : 100;
            int end = 500 + standing;
            for (int i = 0; i < (pit ? end + 800 : 1000); i++)
            {
                double d = i < 100 || !pit ? i : i < 260 ? 100 + (i - 100) * .25 :
                    i < 260 + standing ? 140 : i < end ? 140 + (i - 260 - standing) * .25 : i - end + 200;
                double p = lap + (wrap ? .8503 : .2503) + d / 1000;
                int completed = (int)p;
                bool lane = pit && i >= 100 + Math.Max(0, delay) && i < end + Math.Min(0, delay);
                time += fault == "outlier" && lap == 1 ? .15 : .1;
                if (pit && i == 300 && fault == "gap") time += 1;
                if (pit && i == 300 && fault == "reverse") p -= .00001;
                if (pit && i == 300 && fault == "flicker") lane = false;
                if (pit && i == 601 && fault == "missingB") return results;
                if (pit && i < 100 && fault == "missingA") continue;
                bool lag = pit && wrap && completed > lap && (fault == "stuck" || (fault == "lag" && completed != lastPositionLap));
                lastPositionLap = completed;
                var tick = new PitGateTick {
                    Utc = DateTime.UnixEpoch.AddSeconds(time),
                    Epoch = pit && i >= 300 && fault == "split" ? "other" : "race-binding-segment",
                    Driver = "d", Car = "c", Layout = "layout-forward-origin", Conditions = fault == "rain" && pit ? "wet" : "dry",
                    Sequence = ++sequence, Seconds = time, CompletedLaps = completed - (lag ? 1 : 0), Pct = p - Math.Floor(p),
                    OnPitRoad = lane, Valid = !(pit && i == 300 && fault == "tow"),
                    Clean = !(lap == 1 && i == 150 && fault == "traffic"),
                    EntryUid = lane && i == 100 + Math.Max(0, delay) && fault != "unbound" ? uid : Guid.Empty,
                    Service = fault == "mixed" && lap == prior + 1 ? PitGateService.Repair :
                        fault == "through" ? PitGateService.DriveThrough :
                        fault == "partial" ? PitGateService.Partial : PitGateService.Stop
                };
                var result = tracker.Observe(tick);
                if (pit && i == 150 && fault == "late") tracker.ConfirmLap(late, 2);
                if (tick.CompletedLaps != lastLap && lastLap == 2) late = previous;
                if (tick.CompletedLaps != lastLap && !(fault == "late" && lastLap == 2) && lastLap >= 0)
                {
                    if (fault == "driver" && lastLap == 2) previous.Driver = "different";
                    tracker.ConfirmLap(previous, lastLap);
                    tracker.ConfirmLap(previous, lastLap);
                }
                previous = tick;
                lastLap = tick.CompletedLaps;
                if (result != null) results.Add(result);
            }
        }
        return results;
    }

    private static bool Near(double? actual, double expected) => Math.Abs((actual ?? -999) - expected) < .00001;

    public static int Run(Action<string, bool, string> check)
    {
        int passed = 0;
        void Test(string name, bool ok) { check("GATE-" + name, ok, name); if (ok) passed++; }
        foreach (bool wrap in new[] { false, true })
        {
            string tag = wrap ? "finish" : "straight";
            var rows = Drive(wrap, 5, new[] { 0, 4, -4 });
            Test(tag + "-count", rows.Count == 3);
            if (rows.Count != 3) continue;
            var a = rows[0]; var b = rows[1]; var c = rows[2];
            Test(tag + "-gross", Near(a.GrossSeconds, 50) && Near(b.GrossSeconds, 49.6) && Near(c.GrossSeconds, 49.6));
            Test(tag + "-frozen", a.Provisional && a.APct == b.APct && a.BPct == b.BPct && (a.APct > a.BPct) == wrap);
            Test(tag + "-brackets", Near(a.ABracketSeconds, .1) && Near(a.BBracketSeconds, .1) && a.ErrorBudgetSeconds >= .39);
            Test(tag + "-pair", a.ReferenceCount >= 3 && Near(a.PitSegmentSeconds - a.NormalSegmentSeconds, 40)
                && Near(b.PitSegmentSeconds - b.NormalSegmentSeconds, 40) && Near(c.PitSegmentSeconds - c.NormalSegmentSeconds, 40));
            Test(tag + "-cohort", a.NetMedianSeconds == null && b.NetMedianSeconds == null && Near(c.NetMedianSeconds, 40));
            Test(tag + "-mixed", Drive(wrap, 5, new[] { 0, 0, 0 }, "mixed")[2].NetMedianSeconds == null);
            var few = Drive(wrap, 2, new[] { 0 })[0];
            Test(tag + "-gross-only", few.ReferenceCount < 3 && few.NormalSegmentSeconds == null && few.PitSegmentSeconds > 50 && Near(few.GrossSeconds, 50));
        }
        foreach (string fault in new[] { "missingA", "missingB", "gap", "reverse", "tow", "split", "flicker", "stuck", "unbound" })
            Test(fault, Drive(true, 5, new[] { 0 }, fault).Count == 0);
        foreach (string fault in new[] { "traffic", "late", "rain", "driver" })
        {
            var row = Drive(false, 3, new[] { 0 }, fault)[0];
            Test(fault, row.NormalSegmentSeconds == null && Near(row.GrossSeconds, 50));
        }
        var delayed = Drive(true, 5, new[] { 0 }, "lag");
        Test("lag", delayed.Count == 1 && Near(delayed[0].PitSegmentSeconds - delayed[0].NormalSegmentSeconds, 40));
        var partial = Drive(true, 5, new[] { 0, 0, 0 }, "partial")[2];
        Test("partial", partial.ReferenceCount >= 3 && partial.PairCount == 0 && partial.NetMedianSeconds == null);
        var through = Drive(true, 5, new[] { 0, 0, 0 }, "through")[2];
        Test("through", Near(through.GrossSeconds, 40) && Near(through.NetMedianSeconds, 30));
        var robust = Drive(false, 3, new[] { 0 }, "outlier")[0];
        Test("median", robust.ReferenceCount == 3 && robust.ReferenceRangeSeconds > 4 && Near(robust.PitSegmentSeconds - robust.NormalSegmentSeconds, 40));
        Test("duplicate", Drive(true, 5, new[] { 0, 0 }, "duplicate").Count == 1);
        var drift = Drive(true, 5, new[] { 0, 20, 0 });
        Test("drift", drift.Count == 2 && drift[1].APct == drift[0].APct && drift[1].NetMedianSeconds == null);
        return passed;
    }
}
