using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;

internal static class WearClockTests
{
    private const string Device = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    private const string Owner = "11111111-2222-4333-8444-555555555555";
    private const string Ready = "{\"accepted\":true,\"wearEvidenceV1\":true,\"observation\":{\"enabled\":true,\"mode\":\"on\",\"available\":true,"
        + "\"identity\":{\"deviceId\":\"" + Device + "\",\"ownerUserId\":\"" + Owner + "\"},\"policy\":{\"captureAllowed\":true,\"policyVersion\":2}}}";
    private static readonly DateTime Start = new DateTime(2026, 10, 31, 9, 15, 0, DateTimeKind.Utc);
    private static long Ms(int s) => new DateTimeOffset(Start.AddSeconds(s)).ToUnixTimeMilliseconds();
    private static string Wire(TelemetryEnvelopeV3 frame) => V3PayloadFixtureTests.Serialize(frame);

    private sealed class Source
    {
        internal readonly ObservationPairingBinding Binding = new ObservationPairingBinding(Device, Owner, 7, true);
        internal readonly TyreSnapshotTracker Tracker = new TyreSnapshotTracker();
        internal readonly WearLaunchGate Launch = new WearLaunchGate();
        internal readonly ObservationReadinessCache Cache;
        internal long Now;
        internal string Driver = "user-jaimy";
        internal readonly Dictionary<string, object> Raw = new Dictionary<string, object> {
            ["LFTiresUsed"] = 1, ["RFTiresUsed"] = 1, ["LRTiresUsed"] = 1, ["RRTiresUsed"] = 1,
            ["TireSetsAvailable"] = 255, ["TireSetsUsed"] = 1, ["PlayerTireCompound"] = 1, ["LFtempCL"] = 60
        };
        internal Source()
        {
            Cache = new ObservationReadinessCache(() => Now) { WearConsent = () => Launch.ConsentEpoch };
            Cache.SetCurrentIdentity(Binding, true, null);
            foreach (var key in TyreZoneReader.WearChannels) Raw[key] = .98;
        }
        internal void Reply(int status = 202, string body = Ready) => Cache.Publish(Cache.BeginRequest(Binding, true), status, body);
        internal TelemetryEnvelopeV3 Tick(int s, bool pit = false, bool reset = false)
        {
            var frame = V3PayloadFixtureTests.BuildRepresentativeFrame();
            frame.CapturedAt = Start.AddSeconds(s).ToString("o");
            frame.Sequence += s;
            frame.Session.SessionTimeSeconds = 3725 + s;
            frame.Session.SessionType = "Race";
            frame.Session.ObservedSessionId = "sim-sub123-s1";
            frame.Identity.CurrentDriverId = Driver;
            frame.Track.OnPitRoad = pit;
            var sample = new TelemetrySample { ObservationPairingBinding = Binding, ResetOrTow = reset, SegmentId = "seg-1",
                CurrentDriverId = Driver, CurrentDriverName = frame.Identity.CurrentDriverName, LapNumber = 32,
                ObservedSessionId = frame.Session.ObservedSessionId, SessionTimeSeconds = frame.Session.SessionTimeSeconds,
                ObservationLapContext = new ObservationLapContext(frame.Identity.CarId, 42, "Road America", "Full Course", 123, 1) };
            var reader = new RawChannelReader(null, property => Raw.GetValueOrDefault(property.Substring(RawChannelReader.TelemetryPropertyPrefix.Length)));
            var sets = TyreSnapshotTracker.ReadSets(reader);
            Tracker.Update(TyreZoneReader.Read(reader), sample.SessionTimeSeconds, 31, sets.Used, pit, Start.AddSeconds(s), sample.ObservedSessionId + "|Race");
            Tracker.BindEvidence(sample, frame.TransportSessionId, sets, reader.ReadInt("PlayerTireCompound", 0, 255), Cache.WearGrantFor(Binding));
            frame.Tyres = Tracker.Capture(reader, sample.SessionTimeSeconds, 31, null);
            return frame;
        }
    }

    private sealed class Recorder : HttpMessageHandler
    {
        internal readonly List<string> Bodies = new List<string>();
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Bodies.Add(await request.Content.ReadAsStringAsync(token));
            return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new StringContent(Ready) };
        }
    }

    internal static int Run(Action<string, bool, string> check, Action<string> export = null)
    {
        var n = 0;
        void Test(bool ok, string description) => check("WC" + ++n, ok, description);
        var source = new Source();
        Test(!Wire(source.Tick(0)).Contains("wearEvidenceV1"), "no grant, no metadata");
        foreach (var body in new[] { Ready.Replace("wearEvidenceV1", "lineV1"), Ready.Replace("true,\"observation", "1,\"observation"),
            Ready.Replace("captureAllowed\":true", "captureAllowed\":false"), Ready.Replace(Device, Owner), Ready.Replace("accepted\":true", "accepted\":false"),
            Ready.Replace("wearEvidenceV1\":true", "wearEvidenceV1\":false,\"wearEvidenceV1\":true"), "{}" })
        {
            source.Reply(202, body);
            Test(source.Cache.WearGrantFor(source.Binding) == null, "denied/malformed readiness");
        }
        source.Reply(200);
        Test(source.Cache.WearGrantFor(source.Binding) == null, "not 202");
        var pending = source.Cache.BeginRequest(source.Binding, true);
        source.Now = 60000;
        source.Cache.Publish(pending, 202, Ready);
        Test(source.Cache.WearGrantFor(source.Binding) == null, "late reply cannot arm");
        source.Reply();
        Test(source.Cache.WearGrantFor(source.Binding) != null && source.Cache.WearGrantFor(new ObservationPairingBinding(Device, Owner, 8, true)) == null, "binding generation fenced");
        source.Now--;
        Test(source.Cache.WearGrantFor(source.Binding) == null, "clock regression veto");
        foreach (var offset in new[] { -1, 0, 1 })
        {
            source = new Source();
            source.Reply();
            var first = source.Tick(0);
            var seed = first.Tyres.WearEvidenceV1;
            Test(seed.ZoneMs.Length == 12 && seed.ZoneMs.All(x => x == Ms(0)) && seed.CounterMs.Length == 4
                && seed.CounterMs.All(x => x == Ms(0)) && Guid.TryParseExact(seed.Epoch, "N", out _) && seed.Epoch == seed.Epoch.ToLowerInvariant(), "first observation");
            export?.Invoke(Wire(first));
            for (int i = 1; i <= 5; i++)
            {
                source.Reply();
                if (i == 3 + offset) source.Raw["LFTiresUsed"] = 2;
                if (i == 3) source.Raw["LFwearM"] = .91;
                var f = source.Tick(i, i < 5);
                var e = f.Tyres.WearEvidenceV1;
                Test(e.Epoch == seed.Epoch && e.ZoneMs[1] == Ms(i >= 3 ? 3 : 0) && e.CounterMs[0] == Ms(i >= 3 + offset ? 3 + offset : 0)
                    && e.ZoneMs.Where((x, j) => j != 1).All(x => x == Ms(0)) && e.CounterMs.Skip(1).All(x => x == Ms(0))
                    && f.Tyres.ObservedAt == Start.AddSeconds(i >= 3 ? 3 : 0).ToString("o") && f.Tyres.PitEntry.WearPercent.FrontLeft[1] == 98,
                    "partial LF wear vs counter " + offset + " at " + i);
                export?.Invoke(Wire(f));
            }
            Test(seed.ZoneMs[1] == Ms(0) && seed.CounterMs[0] == Ms(0), "queued times immutable");
        }
        source = new Source(); source.Reply();
        source.Raw["LFwearL"] = .88; source.Raw["LFwearM"] = .84; source.Raw["LFwearR"] = .89;
        var initial = source.Tick(0);
        source.Raw.Remove("LFwearL"); source.Raw.Remove("LFwearM"); source.Raw.Remove("LFTiresUsed");
        var masked = source.Tick(1);
        source.Raw["LFwearL"] = .88;
        var one = source.Tick(2);
        source.Raw["LFwearM"] = .84; source.Raw["LFTiresUsed"] = 1;
        var returned = source.Tick(3);
        Test(masked.Tyres.WearEvidenceV1.ZoneMs[0] == null && masked.Tyres.WearEvidenceV1.CounterMs[0] == null
            && one.Tyres.WearEvidenceV1.ZoneMs[0] == Ms(0) && returned.Tyres.WearEvidenceV1.ZoneMs.All(x => x == Ms(0))
            && returned.Tyres.WearEvidenceV1.CounterMs[0] == Ms(0), "falsepair 89/88/84 and counter return never refresh");
        source.Raw["LFtempCL"] = 70; source.Raw["LFwearM"] = .8397;
        var noisy = source.Tick(4);
        Test(noisy.Tyres.WearPercent.FrontLeft[1] == 84 && noisy.Tyres.WearEvidenceV1.ZoneMs[1] == Ms(0), "temperature plus noise");
        source.Raw["LFtempCL"] = 72; source.Raw["LFwearM"] = .8395;
        Test(source.Tick(5).Tyres.WearEvidenceV1.ZoneMs[1] == Ms(0), "strict 0.05 pp threshold");
        source.Raw["LFwearM"] = .8394;
        var actual = source.Tick(6);
        Test(actual.Tyres.WearEvidenceV1.ZoneMs[1] == Ms(6) && actual.Tyres.WearPercent.FrontLeft[1] == 83.94, "cumulative drift vs frozen baseline");
        foreach (var f in new[] { initial, masked, one, returned, noisy, actual }) export?.Invoke(Wire(f));
        var grant = source.Cache.WearGrantFor(source.Binding);
        Test(source.Tracker.Permitted(actual, grant, Start.AddSeconds(6)) && !source.Tracker.Permitted(actual, grant, Start.AddSeconds(12)), "stale queued frame");
        actual.CapturedAt = Start.ToString("o");
        Test(!source.Tracker.Permitted(actual, grant, Start.AddSeconds(6)), "future evidence");
        source.Driver = "next";
        var changed = source.Tick(7);
        var gap = source.Tick(13);
        Test(changed.Tyres.WearEvidenceV1.Epoch != actual.Tyres.WearEvidenceV1.Epoch && gap.Tyres.WearEvidenceV1.Epoch != changed.Tyres.WearEvidenceV1.Epoch, "driver/gap epochs");
        Test(source.Tick(12).Tyres.WearEvidenceV1 == null && source.Tick(14, reset:true).Tyres.WearEvidenceV1 == null, "backwards clock and tow");
        var frame = source.Tick(15);
        var json = Wire(frame);
        using var doc = JsonDocument.Parse(json);
        Test(doc.RootElement.GetProperty("tyres").GetProperty("wearEvidenceV1").EnumerateObject().Count() == 3 && !json.Contains("Grant"), "only approved shape");
        var budget = V3PayloadBudget.Trim(frame, Wire, Encoding.UTF8.GetByteCount(json) - 1);
        Test(budget.Stages.First() == "wearEvidenceV1" && !budget.Body.Contains("wearEvidenceV1") && budget.Body.Contains("wearPercent")
            && Wire(frame) == json, "budget detaches evidence before core");
        using var recorder = new Recorder();
        using var client = new HttpClient(recorder);
        void Post(bool expire)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, "https://synthetic.invalid/ingest");
            bool Valid() => source.Tracker.Permitted(frame, source.Cache.WearGrantFor(source.Binding), Start.AddSeconds(15));
            using var response = MeasurementSender.LaunchLegacyV3(client, request, source.Launch, null,
                () => { if (!Valid()) frame.Tyres.WearEvidenceV1 = null; return Wire(frame); },
                body => { if (expire) source.Now = 60000; return body; }, 24000, Start, CancellationToken.None, out _, Valid).GetAwaiter().GetResult();
        }
        Post(false); Post(true);
        Test(recorder.Bodies.Count == 2 && recorder.Bodies[0] == json && !recorder.Bodies[1].Contains("wearEvidenceV1") && recorder.Bodies[1].Contains("wearPercent"), "actual HTTP launch rebuild after expiry");
        source.Reply();
        var renewed = source.Tick(16);
        var settings = new ConnectorSettings { TyreTelemetryEnabled = true };
        source.Launch.Update(settings, s => s.TyreTelemetryEnabled = false);
        source.Launch.Update(settings, s => s.TyreTelemetryEnabled = true);
        Test(source.Cache.WearGrantFor(source.Binding) == null && source.Tick(17).Tyres.WearEvidenceV1 == null, "off/on cannot revive grant");
        TyrePublishGate.RemoveWear(renewed);
        Test(!Wire(renewed).Contains("wearEvidenceV1") && renewed.Tyres == null, "RemoveWear");
        foreach (var reason in new[] { "gap", "consent", "driver", "interrupt" })
        {
            var s = new Source();
            s.Reply();
            var old = s.Tick(0).Tyres;
            if (reason == "consent")
            {
                s.Launch.Update(settings, x => x.TyreTelemetryEnabled = false);
                s.Launch.Update(settings, x => x.TyreTelemetryEnabled = true);
                s.Reply();
            }
            if (reason == "driver") s.Driver = "next";
            if (reason == "interrupt") s.Tracker.InterruptEvidence();
            int t = reason == "gap" ? 6 : 1;
            s.Raw["LFwearL"] = .9796;
            var fresh = s.Tick(t).Tyres;
            Test(fresh.WearEvidenceV1.Epoch != old.WearEvidenceV1.Epoch && fresh.WearEvidenceV1.ZoneMs[0] == Ms(t)
                && fresh.WearPercent.FrontLeft[0] == 97.96 && old.WearPercent.FrontLeft[0] == 98, reason + " first raw");
            s.Raw["LFwearL"] = .9793;
            var noise = s.Tick(t + 1).Tyres;
            Test(noise.WearPercent.FrontLeft[0] == 97.96 && noise.WearEvidenceV1.ZoneMs[0] == Ms(t), reason + " noise");
            s.Raw["LFwearL"] = .979;
            var drift = s.Tick(t + 2).Tyres;
            Test(drift.WearPercent.FrontLeft[0] == 97.9 && drift.WearEvidenceV1.ZoneMs[0] == Ms(t + 2), reason + " drift");
        }
        var partial = new Source();
        partial.Reply();
        partial.Tick(0);
        partial.Raw.Remove("LFwearL");
        var absent = partial.Tick(6).Tyres;
        partial.Raw["LFwearL"] = .9796;
        var present = partial.Tick(7).Tyres;
        Test(absent.WearEvidenceV1.ZoneMs[0] == null && present.WearEvidenceV1.ZoneMs[0] == Ms(7)
            && present.WearPercent.FrontLeft[0] == 97.96 && present.WearEvidenceV1.ZoneMs[1] == Ms(6),
            "masked at gap starts on first available raw");
        Mixed(Test);
        return n;
    }

    private static void Mixed(Action<bool, string> test)
    {
        var source = new Source();
        var dir = Directory.CreateTempSubdirectory("wear-test-");
        try
        {
            using var recorder = new Recorder();
            using var client = new HttpClient(recorder);
            var box = LegacyFixture.Open(Path.Combine(dir.FullName, "legacy.json"));
            box.WearLaunch = source.Launch;
            using var host = new ObservationProducerHost(box, new MeasurementIdFactory(),
                new ObservationProducerIdentity("synthetic-token", source.Binding), () => true, () => true,
                fence => new ObservationLedgerStore(Path.Combine(dir.FullName, "obs.json"), fence),
                new ObservationReadinessTransportObserver(new HttpObservationSendTransport(client, 16384), source.Cache),
                () => "{}", null, () => Start, readiness: source.Cache);
            source.Reply(202, Ready.Replace("wearEvidenceV1", "unused"));
            for (int i = 0; i < 3; i++)
            {
                // An empty queue correctly bypasses mixed transport. Supply a due row per attempt.
                var ids = new MeasurementIdFactory();
                var row = new MeasurementEventRecord {
                    EventUid = ids.NewEventUid(), EventId = ids.NextEventLabel(), Kind = "pit_entry",
                    SegmentId = "seg-1", ObservedSessionId = "sim-sub123-s1", ObservedAtUtc = Start, RecordRevision = 1,
                    Evidence = new TyreEvidence("wear_channels", new[] { "wear_percent" }, "test"), Confidence = 0.4
                };
                if (!box.Enqueue(row, out var reason)) throw new Exception(reason);
                var frame = source.Tick(i);
                bool Valid() => source.Tracker.Permitted(frame, source.Cache.WearGrantFor(source.Binding), Start.AddSeconds(i));
                var prepared = false;
                host.SendAsync(() => {
                    if (!Valid()) frame.Tyres.WearEvidenceV1 = null;
                    return Wire(frame);
                }, new Uri("https://synthetic.invalid/ingest"), host.Snapshot(), Start, body => {
                    prepared |= body.Contains("wearEvidenceV1");
                    if (i == 2) source.Tracker.InterruptEvidence();
                    return body;
                }, () => throw new Exception("unexpected fallback"), CancellationToken.None, Valid).GetAwaiter().GetResult();
                test(recorder.Bodies.Count == i + 1 && prepared == (i > 0) && recorder.Bodies[i].Contains("wearEvidenceV1") == (i == 1)
                    && recorder.Bodies[i].Contains("wearPercent"), "mixed HTTP: missing grant, granted next frame, epoch veto/rebuild " + i);
            }
        }
        finally { dir.Delete(true); }
    }
}
