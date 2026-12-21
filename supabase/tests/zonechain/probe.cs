using System;
using System.Collections.Generic;
using System.Text;
using ThreeSM.EnduranceConnector;

// Compiled into DiagnosticsTests. Synthetic channels; replies come from Edge.
internal static class ZoneProbe
{
    static void Main(string[] args)
    {
        var scenario = args[0];
        var step = scenario switch { "before" => 43, "same" => 44, "after" => 45, _ => -1 };
        var binding = new ObservationPairingBinding("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "11111111-2222-4333-8444-555555555555", 7, true);
        var launch = new WearLaunchGate();
        long clock = 0;
        var cache = new ObservationReadinessCache(() => clock) { WearConsent = () => launch.ConsentEpoch };
        cache.SetCurrentIdentity(binding, true, null);
        var gate = new TyrePublishGate();
        var tracker = new TyreSnapshotTracker();
        var raw = new Dictionary<string, object> {
            ["LFTiresUsed"] = 1, ["RFTiresUsed"] = 1, ["LRTiresUsed"] = 1, ["RRTiresUsed"] = 1,
            ["TireSetsAvailable"] = 5, ["TireSetsUsed"] = 1, ["PlayerTireCompound"] = 1, ["LFtempCL"] = 60
        };
        foreach (var key in TyreZoneReader.WearChannels) raw[key] = .99;
        if (scenario == "unknown") raw["LFwearM"] = .98;
        if (scenario == "mask") { raw["LFwearL"] = .88; raw["LFwearM"] = .84; raw["LFwearR"] = .89; }
        var reader = new RawChannelReader(null, key => raw.GetValueOrDefault(key.Substring(RawChannelReader.TelemetryPropertyPrefix.Length)));
        var frame = V3PayloadFixtureTests.BuildMinimalFrame();
        frame.Source = new V3Source { ConnectorVersion = "0.7.6.12", SimHubVersion = "9.3.1" };
        frame.TransportSessionId = "simhub-" + 11.ToString("x32");
        frame.Sequence = 0;
        frame.Identity.CurrentDriverId = "driver-a";
        frame.Identity.CurrentDriverName = "Driver A";
        frame.Identity.CarId = "car";
        frame.Identity.TrackId = 42;
        frame.Identity.TrackName = "Track É";
        frame.Identity.TrackConfig = "GP";
        frame.Session.SessionType = "Race";
        frame.Session.ObservedSessionId = "sim-sub11-s3";
        frame.Session.IsInCar = true;
        frame.PitService = new V3PitService();
        frame.RaceState.Incidents = 0;
        var sample = new TelemetrySample {
            ObservationPairingBinding = binding, ResetOrTow = false, SegmentId = "seg-1",
            CurrentDriverId = frame.Identity.CurrentDriverId, CurrentDriverName = frame.Identity.CurrentDriverName,
            ObservedSessionId = frame.Session.ObservedSessionId,
            ObservationLapContext = new ObservationLapContext("car", 42, "Track É", "GP", 11, 3)
        };
        // Compressed laps fit within the real Edge freshness window.
        var start = DateTime.UtcNow.AddSeconds(-12);
        start = start.AddTicks(-(start.Ticks % TimeSpan.TicksPerSecond));
        for (int t = 0; t <= 47; t++)
        {
            clock = 250L * t;
            var now = start.AddMilliseconds(clock);
            if (t == 1) raw["LFtempCL"] = 62;
            bool pit = t >= 42 && t < 47;
            int lap = 1 + t / 8;
            if (t == step) raw["LFTiresUsed"] = 2;
            if (scenario == "mask")
            {
                if (t == 3) { raw.Remove("LFwearL"); raw.Remove("LFwearM"); }
                if (t == 4) raw["LFwearL"] = .88;
                if (t == 44) raw["LFwearM"] = .84;
            }
            else if (scenario == "noise")
            {
                if (t == 4 || t == 44) { raw["LFtempCL"] = 60 + t; raw["LFwearM"] = t == 4 ? .9897 : .9896; }
            }
            else if (t == 4 || t == 44) raw["LFwearM"] = t == 4 ? .98 : .91;
            sample.LapNumber = lap + 1;
            double seconds = clock / 1000.0;
            sample.SessionTimeSeconds = seconds;
            var sets = TyreSnapshotTracker.ReadSets(reader);
            tracker.Update(TyreZoneReader.Read(reader), seconds, lap, sets.Used, pit, now, sample.ObservedSessionId + "|Race");
            var grant = cache.WearGrantFor(binding);
            tracker.BindEvidence(sample, frame.TransportSessionId, sets, reader.ReadInt("PlayerTireCompound", 0, 255), grant);
            var tyres = tracker.Capture(reader, seconds, lap, null);
            if (!gate.ShouldPublish(TyreSignature.Of(tyres), clock, 30000, pit)) continue;
            frame.Sequence++;
            frame.CapturedAt = now.ToString("o");
            frame.Session.SessionTimeSeconds = seconds;
            frame.Timing.CompletedLaps = lap;
            frame.Track.OnPitRoad = pit;
            frame.Fuel = new V3Fuel { FuelLitres = 70 - lap + (t >= 45 && step < 0 ? 10 : 0) };
            frame.Tyres = tyres;
            if (!tracker.Permitted(frame, grant, now)) throw new Exception("wear launch denied");
            var request = cache.BeginRequest(binding, true);
            Console.WriteLine(Convert.ToBase64String(Encoding.UTF8.GetBytes(V3PayloadFixtureTests.Serialize(frame))));
            var reply = Console.ReadLine().Split(' ', 2);
            cache.Publish(request, int.Parse(reply[0]), Encoding.UTF8.GetString(Convert.FromBase64String(reply[1])));
            if ((cache.WearGrantFor(binding) != null) != (scenario != "off")) throw new Exception("unexpected grant");
        }
    }
}
