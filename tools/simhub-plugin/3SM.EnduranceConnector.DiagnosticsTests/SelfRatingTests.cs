using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;
using Row = System.Collections.Generic.Dictionary<string, object>;

internal static class SelfRatingTests
{
    const string Ack = "{\"accepted\":true,\"selfRatingUserId\":42}";
    static ObservationProducerIdentity Pair() => new("synthetic", new ObservationPairingBinding(
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "11111111-2222-4333-8444-555555555555", 3, true));

    // Synthetic values in the SDK shape of iRDashies test-data/GT3 Sprint Arrays.
    sealed class Fixture
    {
        internal readonly Row Weekend = new() { ["Category"] = "SportsCar", ["SimMode"] = "full", ["SubSessionID"] = 23 };
        internal readonly Row Telemetry = new() { ["PlayerCarIdx"] = 7, ["IsOnTrack"] = true, ["IsOnTrackCar"] = true, ["IsReplayPlaying"] = false };
        internal readonly Row Driver = new() { ["DriverCarIdx"] = 7, ["DriverUserID"] = 42, ["PaceCarIdx"] = 0 };
        internal readonly Row Own = new() { ["CarIdx"] = 7, ["UserID"] = 42, ["IRating"] = 1900, ["LicLevel"] = 18,
            ["LicSubLevel"] = 345, ["LicString"] = "A 3.45", ["CarIsAI"] = 0, ["IsSpectator"] = 0, ["CarIsPaceCar"] = 0 };
        internal readonly Row Other = new() { ["CarIdx"] = 2, ["UserID"] = 91, ["IRating"] = 8888 };
        internal readonly TelemetryEnvelopeV3 Frame = V3PayloadFixtureTests.BuildMinimalFrame();
        internal readonly SelfRatingSync Sync = new();
        internal ObservationProducerIdentity Id = Pair();
        internal Fixture()
        {
            Frame.Source = new V3Source { ConnectorVersion = "0.7.6.13", SimHubVersion = "9.3.1" };
            Frame.Identity.CurrentDriverId = "not-an-sdk-id";
            Frame.Identity.CurrentDriverName = "Synthetic Driver";
            Frame.Session.IsInCar = true;
            Frame.Session.SessionType = "Race";
            Frame.Session.ObservedSessionId = "sim-sub23-s3";
            Frame.TransportSessionId = "simhub-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
            Driver["Drivers"] = new[] { Other, Own };
        }
        internal SelfRatingSync.Offer Capture(long now) => Sync.Capture(Id, Frame,
            new { RawData = new { Telemetry, SessionData = new { WeekendInfo = Weekend, DriverInfo = Driver } } }, now);
        internal string Send(SelfRatingSync.Offer offer, long now, string body = "{}") => Sync.Append(body, offer, Id, Frame.TransportSessionId, now);
        internal void Complete(SelfRatingSync.Offer offer, int user, long now) => Sync.Complete(offer, Id, Frame.TransportSessionId, user, now);
        internal void Grant()
        {
            var offer = Capture(0);
            Send(offer, 0);
            Complete(offer, SelfRatingSync.ReadAck(202, Ack), 1);
        }
    }

    public static int Run(Action<string, bool, string> check)
    {
        int n = 0;
        void Test(bool ok, string detail) => check("SELF" + ++n, ok, detail);
        var f = new Fixture();
        var probe = f.Capture(0);
        Test(f.Send(probe, 0) == "{\"selfRatingProbe\":true}", "only discovery before permission");
        f.Complete(probe, 0, 1);
        f.Complete(probe, 42, 2);
        Test(f.Capture(59999) == null && f.Send(f.Capture(60000), 60000).Contains("selfRatingProbe"), "denied and late ACK, minute throttle");
        foreach (var bad in new[] { "null", "false", "0", "-1", "1.5", "42.00000000000000001", "+42", "042", "2147483648", "\"42\"", "{}", "42,\"selfRatingUserId\":42" })
            Test(SelfRatingSync.ReadAck(202, Ack.Replace("42", bad)) == 0, "strict ACK type, range and uniqueness");
        foreach (var bad in new[] { Ack.Replace("true", "false"), "{\"nested\":" + Ack + "}", Ack + "x", "{}", null })
            Test(SelfRatingSync.ReadAck(202, bad) == 0, "missing, malformed or rejected ACK");
        Test(SelfRatingSync.ReadAck(200, Ack) == 0 && SelfRatingSync.ReadAck(202, Ack) == 42, "accepted 202 only");
        f = new Fixture(); f.Grant();
        var offer = f.Capture(500);
        f.Frame.RatingOffer = offer;
        var core = V3PayloadFixtureTests.Serialize(f.Frame);
        Test(!core.Contains("selfRating") && !core.Contains("RatingOffer"), "no personal extension in core");
        using var wire = JsonDocument.Parse(f.Send(offer, 500, core));
        var value = wire.RootElement.GetProperty("selfRating");
        Test(value.EnumerateObject().Count() == 8 && value.GetProperty("userId").GetInt32() == 42
            && new[] { "playerCarIdx", "driverCarIdx", "carIdx" }.All(k => value.GetProperty(k).GetInt32() == 7)
            && value.GetProperty("category").GetString() == "sports_car" && value.GetProperty("iRating").GetInt32() == 1900
            && value.GetProperty("licenseClass").GetString() == "A" && value.GetProperty("safetyRating").GetDecimal() == 3.45m,
            "exact SDK self-only sample");
        f.Complete(offer, 42, 501);
        Test(f.Capture(180000) == null, "no second submission for acknowledged session");
        f.Weekend["SubSessionID"] = 24;
        Test(f.Send(f.Capture(180001), 180001).Contains("selfRatingProbe"), "new session needs discovery");
        foreach (var change in new Action<Fixture>[] {
            x => x.Id = Pair(), x => x.Id = null, x => x.Frame.TransportSessionId = "changed", x => x.Frame.Session.IsInCar = false,
            x => x.Weekend["Category"] = "Road", x => x.Weekend["Category"] = "Formula", x => x.Weekend["SimMode"] = "replay",
            x => x.Weekend.Remove("Category"), x => x.Telemetry["IsReplayPlaying"] = true, x => x.Telemetry.Remove("IsOnTrack"),
            x => x.Telemetry["IsOnTrackCar"] = 0, x => x.Telemetry["PlayerCarIdx"] = 7.1, x => x.Driver["DriverCarIdx"] = 6,
            x => x.Driver["DriverUserID"] = 91, x => x.Driver.Remove("DriverUserID"), x => x.Driver["PaceCarIdx"] = 7,
            x => x.Other["CarIdx"] = 7, x => x.Other["UserID"] = 42, x => x.Other.Remove("CarIdx"), x => x.Own["CarIdx"] = 3,
            x => x.Own["UserID"] = 91, x => x.Own["CarIsAI"] = 1, x => x.Own["CarIsPaceCar"] = 1, x => x.Own["IsSpectator"] = 1,
            x => x.Own.Remove("IsSpectator"), x => x.Own["IRating"] = 1, x => x.Own["IRating"] = 20001,
            x => x.Own["LicSubLevel"] = 500, x => x.Own["LicSubLevel"] = 99, x => x.Own["LicLevel"] = 21,
            x => x.Own["LicString"] = "B 3.45", x => x.Telemetry["PlayerCarIdx"] = x.Driver["DriverCarIdx"] = x.Own["CarIdx"] = 64 })
        {
            f = new Fixture(); f.Grant(); change(f);
            Test(f.Capture(500) == null, "reject changed authority, ambiguous occupant or invalid SDK evidence");
        }
        f = new Fixture(); f.Grant(); offer = f.Capture(119999);
        Test(offer != null && f.Send(offer, 120000) == "{}", "permission also expires before launch");
        f = new Fixture(); f.Grant(); offer = f.Capture(10); f.Id = Pair();
        Test(f.Send(offer, 11) == "{}", "queued sample cannot cross re-pair");
        f = new Fixture(); probe = f.Capture(0);
        var large = "{\"a\":\"" + new string('é', 11990) + "\"}";
        Test(f.Send(probe, 0, large) == large, "UTF-8 budget preserves existing frame");
        f.Complete(probe, 42, 1);
        Test(f.Send(f.Capture(2), 2).Contains("selfRatingProbe"), "omitted probe cannot grant");
        foreach (var level in new[] { 1, 5, 9, 13, 17 })
        {
            f = new Fixture(); f.Grant(); f.Own.Remove("LicString"); f.Own["LicLevel"] = level;
            f.Own["LicSubLevel"] = 499; f.Own["IRating"] = 20000;
            var sample = f.Capture(2)?.Value;
            Test(sample?.License == "RDCBA"[(level - 1) / 4].ToString() && sample.Safety == 4.99m, "verified license bounds");
        }
        f = new Fixture(); probe = f.Capture(0); f.Send(probe, 0); f.Id = Pair(); f.Complete(probe, 42, 5);
        Test(f.Capture(500) == null, "late response cannot grant another pair");
        f = new Fixture(); f.Grant(); offer = f.Capture(500); f.Send(offer, 500); f.Complete(offer, 0, 501);
        Test(f.Capture(1000) == null, "no sample retry after revocation");
        Http(Test).GetAwaiter().GetResult();
        return n;
    }

    sealed class Receiver : HttpMessageHandler
    {
        internal readonly List<string> Bodies = new();
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken token)
        {
            var body = await req.Content.ReadAsStringAsync(token);
            Bodies.Add(body);
            var reply = MeasurementObservationHostTests.AckAll(body).Insert(1, Ack.Substring(1, Ack.Length - 2) + ",");
            return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new StringContent(reply) };
        }
    }

    static async Task Http(Action<bool, string> test)
    {
        var dir = Directory.CreateTempSubdirectory("self-rating-");
        try
        {
            var f = new Fixture();
            var receiver = new Receiver();
            using var client = new HttpClient(receiver);
            var endpoint = new Uri("https://synthetic.invalid/ingest");
            var now = DateTime.UtcNow;
            f.Frame.CapturedAt = now.ToString("o");
            var box = LegacyFixture.Open(Path.Combine(dir.FullName, "legacy.json"));
            var ids = new MeasurementIdFactory();
            using var host = new ObservationProducerHost(box, ids, f.Id, () => true, () => true,
                fence => new ObservationLedgerStore(Path.Combine(dir.FullName, "obs.json"), fence),
                new HttpObservationSendTransport(client, 16384), () => "{}", null, () => now);
            var probe = f.Capture(0);
            string Core() => V3PayloadFixtureTests.Serialize(f.Frame);
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint);
            using var response = await MeasurementSender.LaunchLegacyV3(client, request, new WearLaunchGate(), null,
                Core, body => f.Send(probe, 0, body), 24000, now, CancellationToken.None, out _);
            f.Complete(probe, SelfRatingSync.ReadAck((int)response.StatusCode, await response.Content.ReadAsStringAsync()), 1);
            f.Frame.Sequence++;
            var sample = f.Capture(500);
            var row = new MeasurementEventRecord { EventUid = ids.NewEventUid(), EventId = ids.NextEventLabel(), Kind = "pit_entry",
                SegmentId = "seg-a", ObservedSessionId = "session-a", ObservedAtUtc = now, RecordRevision = 1, Confidence = 0.4 };
            if (!box.Enqueue(row, out var reason)) throw new Exception(reason);
            var result = await host.SendAsync(Core, endpoint, f.Id, now, body => f.Send(sample, 500, body),
                () => Task.CompletedTask, CancellationToken.None);
            test(receiver.Bodies.Count == 2 && receiver.Bodies[0].Contains("\"selfRatingProbe\":true")
                && receiver.Bodies[1].Contains("\"selfRating\":{") && receiver.Bodies[1].Contains(row.EventUid)
                && result?.RatingAck == 42 && result.LegacyCleanupApplied, "legacy probe to mixed HTTP sample preserves measurement ACK");
            test(!dir.GetFiles().Any(file => File.ReadAllText(file.FullName).Contains("selfRating")), "no rating in persisted queues");
            var export = Environment.GetEnvironmentVariable("SELF_RATING_FIXTURES");
            if (!string.IsNullOrEmpty(export))
            {
                Directory.CreateDirectory(export);
                File.WriteAllText(Path.Combine(export, "probe.json"), receiver.Bodies[0]);
                File.WriteAllText(Path.Combine(export, "sample.json"), receiver.Bodies[1]);
            }
        }
        finally { dir.Delete(true); }
    }
}
