using System;
using System.Text.Json;
using ThreeSM.EnduranceConnector;

// 0.7.1: het bandenhek en de vingerafdruk zijn pure logica (geen SimHub-referentie),
// dus ze zijn hier los te testen. Zelfde stijl als FaseDTests: elke regel is één
// PASS/FAIL met bewijs, geen testframework.
internal static class TyreGateTests
{
    public static void Run(Action<string, bool, string> check)
    {
        const int interval = 30000;
        var gate = new TyrePublishGate();
        var a = Sample("2026-10-27T10:00:00.000Z", 95.81, 31.0);
        var b = Sample("2026-10-27T10:00:00.000Z", 95.81, 31.0);
        var c = Sample("2026-10-27T10:05:00.000Z", 61.2, 33.5);

        check("G01", gate.ShouldPublish(TyreSignature.Of(a), 1000, interval), "eerste blok gaat mee");
        check("G02", !gate.ShouldPublish(TyreSignature.Of(b), 2000, interval), "identiek blok binnen 30 s gaat niet mee");
        check("G03", !gate.ShouldPublish(TyreSignature.Of(b), 30999, interval), "identiek blok op 29,999 s gaat niet mee");
        check("G04", gate.ShouldPublish(TyreSignature.Of(b), 31000, interval), "hartslag op 30 s gaat mee");
        check("G05", gate.ShouldPublish(TyreSignature.Of(c), 32000, interval), "gewijzigd blok gaat direct mee");
        check("G06", TyreSignature.Of(a) == TyreSignature.Of(b), "zelfde inhoud = zelfde signatuur");
        check("G07", TyreSignature.Of(a) != TyreSignature.Of(c), "andere wear = andere signatuur");

        gate.Reset();
        check("G08", gate.ShouldPublish(TyreSignature.Of(b), 32001, interval), "reset dwingt opnieuw verzenden af");
        check("G09", !gate.ShouldPublish(null, 32002, interval), "geen meting = nooit verzenden");

        var zero = new TyrePublishGate();
        check("G10",
            zero.ShouldPublish("x", 0, 0) && !zero.ShouldPublish("x", 29999, 0) && zero.ShouldPublish("x", 30000, 0),
            "interval 0 valt terug op 30 s");

        var pit = new TyrePublishGate();
        var signature = TyreSignature.Of(a);
        check("G11",
            pit.ShouldPublish(signature, 1000, interval) && pit.ShouldPublish(signature, 2000, interval, true)
            && pit.ShouldPublish(signature, 2500, interval)
            && !pit.ShouldPublish(signature, 3000, interval),
            "ook het eerste uitritframe gaat direct mee, daarna weer gedempt");

    }

    private static void PitExitChecks(Action<string, bool, string> check)
    {
        const int interval = 30000;
        var a = Sample("2026-10-27T10:00:00.000Z", 95.81, 31.0);
        var signature = TyreSignature.Of(a);
        var visit = new TyrePublishGate();
        var states = new bool?[] { true, null, false, false };
        var expected = new[] { true, false, true, false };
        for (int i = 0; i < states.Length; i++)
        {
            var frame = V3PayloadFixtureTests.BuildRepresentativeFrame();
            frame.Track.OnPitRoad = states[i];
            frame.Tyres = visit.ShouldPublish(signature, (i + 1) * 1000, interval, frame.Track.OnPitRoad) ? a : null;
            using var json = JsonDocument.Parse(V3PayloadFixtureTests.Serialize(frame));
            var status = json.RootElement.GetProperty("track").GetProperty("onPitRoad");
            var sent = json.RootElement.TryGetProperty("tyres", out var tyres);
            var observed = sent ? tyres.GetProperty("observedAt").GetString() : null;
            check("G22-" + i, status.Deserialize<bool?>() == states[i] && sent == expected[i]
                && (!sent || observed == "2026-10-27T10:00:00.000Z"),
                $"onPitRoad={status.GetRawText()} tyres={sent} observedAt={observed ?? "absent"}");
        }

        var refresh = new TyrePublishGate();
        var changed = TyreSignature.Of(Sample("2026-10-27T10:00:01.000Z", 94.2, 31.0));
        check("G23", refresh.ShouldPublish(signature, 1000, interval, true)
            && refresh.ShouldPublish(changed, 2000, interval, null)
            && !refresh.ShouldPublish(changed, 3000, interval, null)
            && refresh.ShouldPublish(changed, 32000, interval, null)
            && refresh.ShouldPublish(changed, 33000, interval, false)
            && !refresh.ShouldPublish(changed, 34000, interval, false),
            "wijziging en hartslag bij onbekende pitstatus verbruiken de uitrit niet");
    }

    internal static void SnapshotChecks(Action<string, bool, string> check)
    {
        var onlySets = new V3Tyres { ObservedAt = "a", Lap = 1, SessionTimeSeconds = 1, Sets = new V3TyreSets { Used = 1 } };
        var initial = TyreSignature.Of(onlySets);
        onlySets.ObservedAt = "b"; onlySets.Lap++; onlySets.SessionTimeSeconds++;
        check("G12", initial == TyreSignature.Of(onlySets), "send time does not change set-only evidence");
        onlySets.Sets.Used++;
        check("G13", initial != TyreSignature.Of(onlySets), "set-only increments still publish");

        var tracker = new TyreSnapshotTracker();
        var t = new DateTime(2026, 11, 1, 0, 0, 0, DateTimeKind.Utc);
        var incoming = new TyreZoneReading(new[] { new double?[] { 70 } }, null);
        var fresh = new TyreZoneReading(new[] { new double?[] { 99 } }, null);
        tracker.Update(incoming, 100, 1, 1, false, t);
        tracker.Update(fresh, 101, 2, 2, true, t.AddSeconds(1));
        tracker.Update(fresh, 102, 2, 2, false, t.AddSeconds(2));
        check("G14", tracker.PitEntry?.SetsUsed == 1 && tracker.PitEntry.SessionTimeSeconds == 101
            && tracker.PitEntry.WearPercent[0][0] == 70 && tracker.Last.WearPercent[0][0] == 99,
            "an entire visit between sends retains entry time, incoming wear and incoming counter");
        tracker.Update(fresh, 110, 2, 2, true, t.AddSeconds(10));
        check("G15", tracker.PitEntry?.SessionTimeSeconds == 110 && tracker.PitEntry.SetsUsed == 2, "second visit replaces anchor");
        tracker.Update(fresh, 111, 2, 2, false, t.AddSeconds(11));
        tracker.Update(fresh, 250, 3, 2, true, t.AddSeconds(150));
        check("G16", tracker.PitEntry?.SessionTimeSeconds == 250, "expired anchor cannot swallow next flank");
        tracker.Update(fresh, 370, 4, 2, true, t.AddSeconds(270));
        check("G17", tracker.PitEntry != null, "120 s inclusive");
        tracker.Update(fresh, 371, 4, 2, true, t.AddSeconds(271));
        check("G18", tracker.PitEntry == null, "121 s expires");
        tracker.Update(incoming, 1, 0, 1, false, t.AddSeconds(272));
        tracker.Update(new TyreZoneReading(null, null), 2, 0, null, true, t.AddSeconds(273));
        check("G19", tracker.Last == null && tracker.PitEntry == null, "empty tick cannot fabricate pit wear");
        tracker.Update(fresh, 10, 0, 1, false, t.AddSeconds(274), "practice");
        tracker.Update(fresh, 11, 0, 1, true, t.AddSeconds(275), "practice");
        check("G20", tracker.Update(fresh, 12, 0, 1, false, t.AddSeconds(276), "race")
            && tracker.Last.SessionTimeSeconds == 12 && tracker.Last.Trigger == "session_start" && tracker.PitEntry == null,
            "same values and forward clock still restart on session change");
        var frame = new TelemetryEnvelopeV3 { Tyres = onlySets, Vehicle = new V3Vehicle {
            FrontLeft = new V3Tyre { WearPercent = 80, Pressure = 32 }, RearRight = new V3Tyre { WearPercent = 70, Temperature = 60 } } };
        TyrePublishGate.RemoveWear(frame);
        check("G21", frame.Tyres == null && frame.Vehicle.FrontLeft.WearPercent == null && frame.Vehicle.RearRight.WearPercent == null
            && frame.Vehicle.FrontLeft.Pressure == 32 && frame.Vehicle.RearRight.Temperature == 60,
            "disabling wear after capture preserves independent vehicle readings");
        PitExitChecks(check);
    }

    private static V3Tyres Sample(string observedAt, double frontLeftWear, double airTempC)
    {
        return new V3Tyres
        {
            ObservedAt = observedAt,
            SessionTimeSeconds = 1850.5,
            Lap = 42,
            Trigger = "sim_refresh",
            CompoundId = 1,
            WearPercent = new V3TyreZones
            {
                FrontLeft = new double?[] { frontLeftWear, 96.0, 95.0 },
                FrontRight = new double?[] { 95.0, 96.0, 95.5 },
                RearLeft = new double?[] { 92.0, 93.0, 92.5 },
                RearRight = new double?[] { 92.5, 93.5, 93.0 },
            },
            CarcassTempC = new V3TyreZones
            {
                FrontLeft = new double?[] { 78.0, 80.0, 82.0 },
                FrontRight = new double?[] { 79.0, 81.0, 83.0 },
                RearLeft = new double?[] { 74.0, 76.0, 78.0 },
                RearRight = new double?[] { 75.0, 77.0, 79.0 },
            },
            Sets = new V3TyreSets { Used = 3, Available = 5 },
            Environment = new V3TyreEnvironment
            {
                TrackTempC = 31.0,
                AirTempC = airTempC,
                RubberState = "moderate usage",
            },
        };
    }
}
