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

// Synthetic SDK images, actual factory gate, pipeline, disk restart, HTTP bytes and ACK handling.
internal static class LineWireTests
{
    const string Device = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const string Owner = "11111111-2222-4333-8444-555555555555";
    const string Old = NormalObservationUpgradeTests.Response;
    static readonly string Ready = Old.Insert(1, "\"lineV1\":true,");
    static readonly DateTime Start = new DateTime(2026, 12, 1, 0, 0, 0, DateTimeKind.Utc);
    static readonly ObservationLapContext Context = new ObservationLapContext("car", 42, "Track É", "GP", 42, 3);

    sealed class Receiver : HttpMessageHandler
    {
        internal readonly List<string> Posts = new List<string>();
        internal string Grant = Ready;
        internal string Unacknowledged;
        internal bool LoseNextAck;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken token)
        {
            if (req.Method != HttpMethod.Post || req.Headers.Authorization.Parameter != "synthetic") throw new InvalidOperationException();
            var bytes = await req.Content.ReadAsByteArrayAsync();
            var body = new UTF8Encoding(false, true).GetString(bytes);
            if (LoseNextAck)
            {
                LoseNextAck = false;
                Unacknowledged = body;
                return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new StringContent(Grant) };
            }
            Posts.Add(body);
            var reply = MeasurementObservationHostTests.AckAll(body).Insert(1, Grant.Substring(1, Grant.Length - 2) + ",");
            return new HttpResponseMessage(HttpStatusCode.Accepted) { Content = new StringContent(reply) };
        }
    }

    public static int Run(Action<string, bool, string> check)
    {
        int n = 0;
        foreach (var mode in new[] { "race", "dry", "practice", "swap", "old", "legacy" })
        {
            var dir = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "line-" + Guid.NewGuid().ToString("N")));
            try { Ride(dir.FullName, mode, (pass, detail) => check("LW" + (++n), pass, mode + " " + detail)).GetAwaiter().GetResult(); }
            finally { dir.Delete(true); }
        }
        return n;
    }

    static async Task Ride(string dir, string mode, Action<bool, string> test)
    {
        var path = Path.Combine(dir, "ledger.json");
        var fixtures = Environment.GetEnvironmentVariable("LINE_V1_FIXTURES");
        var receiver = new Receiver { Grant = mode == "old" ? Old : Ready };
        using var client = new HttpClient(receiver);
        var optIn = true;
        long clock = 0;
        var cache = new ObservationReadinessCache(() => clock);
        var id = new ObservationProducerIdentity("synthetic", new ObservationPairingBinding(Device, Owner, 1, true));
        // Freeze the ride once. Only the live envelope follows the wall clock.
        bool chain = Environment.GetEnvironmentVariable("LINE_V1_CHAIN") == mode;
        var limits = new MeasurementLimits { MaxFrameBodyBytes = 24000 };
        if (chain && Environment.GetEnvironmentVariable("LINE_V1_BATCH") != "1") limits.MaxLapsPerFrame = 1;
        var now = chain ? DateTime.UtcNow : Start.AddMinutes(12);
        var rideStart = chain ? now.AddSeconds(-361) : Start;
        MeasurementOutbox box = null;
        ObservationProducerHost Open()
        {
            box = new MeasurementOutbox(path + ".legacy"); box.Load();
            return new ObservationProducerHost(box, new MeasurementIdFactory(), id, () => optIn, () => false,
                fence => new ObservationLedgerStore(path, fence),
                new ObservationReadinessTransportObserver(new HttpObservationSendTransport(client, 16384), cache),
                () => ConnectorCapabilities.Implemented().ToJson(), limits, () => now, null, cache);
        }
        ObservationLedgerEntry[] Disk()
        {
            var ledger = new ObservationLedgerStore(path); ledger.Load();
            if (ledger.IsFailedClosed) throw new InvalidDataException("reload");
            return ledger.Entries.ToArray();
        }
        void Publish(string body, int status = 202) => cache.Publish(cache.BeginRequest(id), status, body);
        var type = mode == "practice" ? "Practice" : "Race";
        int rounds = mode == "race" && !chain ? 6 : 3;
        int rideId = 11 + Array.IndexOf(new[] { "race", "dry", "practice", "swap", "old", "legacy" }, mode);
        var session = "sim-sub" + rideId + "-s3";
        const int lapMs = 90000;
        using (var host = Open())
        {
            var probe = new TelemetrySample();
            bool Enabled() { host.BindSample(probe, Context); return probe.LineV1Enabled; }
            Publish(Ready); test(Enabled(), "bound 202");
            Publish(Ready, 200); test(!Enabled(), "not 202");
            foreach (var invalid in new[] { Old, Ready.Replace("[1,2]", "[1]"), Ready.Replace(Owner, Device),
                Ready.Replace("\"lineV1\":true", "\"lineV1\":\"true\""), Ready.Replace("\"captureAllowed\":true", "\"captureAllowed\":false"),
                Ready.Replace("\"accepted\":true", "\"accepted\":false"), Ready.Insert(1, "\"lineV1\":false,") })
            { Publish(invalid); test(!Enabled(), "no forged capability"); }
            Publish(Ready); clock = ObservationReadinessCache.TtlMilliseconds;
            test(!Enabled(), "expired");
            bool? late = null;
            host.Observe(() => { Publish(Ready); late = Enabled(); return null; });
            test(late == false && Enabled(), "grant during factory waits for next callback");
            optIn = mode != "legacy";
            Publish(receiver.Grant);
            bool factory = true;
            for (int ms = lapMs - 950; ms <= (rounds + 1) * lapMs + 150; ms += 100)
            {
                clock += 100;
                if (clock % 30000 == 0) Publish(receiver.Grant);
                host.Observe(() => {
                    var lap = 1 + ms / lapMs;
                    var sdk = LineMeasurementTests.Image(ms, lap, mode, lapMs);
                    bool swap = mode == "swap" && ms >= 225000;
                    var s = new TelemetrySample { ObservedAtUtc = rideStart.AddMilliseconds(ms), SdkTick = sdk.TickCount,
                        SessionTimeSeconds = ms / 1000d, LapNumber = lap, CurrentDriverId = swap ? "driver-b" : "driver-a",
                        CurrentDriverName = swap ? "Driver B" : "Driver A", ObservedSessionId = session, OnPitRoad = false,
                        InPitStall = false, FuelLitres = mode == "dry" ? (double?)null : 60 - ms * 3d / lapMs,
                        AirTempC = 20, TrackTempC = 30, LatAccelG = 1, LongAccelG = 0 };
                    IrSdkImage.PopulateResetEvidence(s, sdk);
                    host.BindSample(s, Context);
                    factory &= s.LineV1Enabled == (mode != "old" && optIn);
                    if (s.LineV1Enabled) IrSdkImage.PopulateLineEvidence(s, sdk, type, true, lap - 1,
                        new RawChannelReader(new { RawData = new {
                            SessionData = new { DriverInfo = new { DriverCarIdx = 0, DriverCarIsElectric = false } },
                            Telemetry = new { PlayerCarIdx = 0, SessionUniqueID = 42, SessionFlags = 4u }
                        } }, null), s.CurrentDriverName);
                    return s;
                });
            }
            test(factory, "gate inside sample factory before evidence");
        }
        var disk = Disk();
        var rows = disk.Select(e => JsonDocument.Parse(e.RowJson).RootElement).ToArray();
        var facts = rows.Where(r => r.GetProperty("observation").TryGetProperty("lineV1", out _)).ToArray();
        test(mode == "legacy" ? rows.Length == 0 : rows.Length == rounds + 1 && facts.Length == (mode == "old" ? 0 : mode == "swap" ? 2 : rounds), "frozen rows=" + rows.Length + " lines=" + facts.Length);
        if (mode == "race" && facts.Length > 0)
        {
            var first = disk.First(e => e.RowJson.Contains("\"lineV1\":"));
            var obsJson = facts[0].GetProperty("observation").GetRawText();
            foreach (int limit in new[] { 2048, 2049 })
            {
                // Padding inside the object counts. Include a multibyte context in the measured slice.
                var padded = obsJson.Insert(1, new string(' ', limit - Encoding.UTF8.GetByteCount(obsJson)));
                var offer = ObservationOfferedRow.TryCreate(first.Uid, first.RecordRevision, first.RowJson.Replace(obsJson, padded),
                    ObservationAckLane.Observation, id.Binding, out _);
                test((offer != null) == (limit == 2048), "observation byte boundary " + limit);
            }
            foreach (var bad in new[] { first.RowJson.Replace("\"version\":2", "\"version\":1"),
                first.RowJson.Replace("\"startGapMs\":100", "\"startGapMs\":251"),
                first.RowJson.Replace("\"regime\":", "\"extra\":true,\"regime\":"),
                first.RowJson.Replace("\"startMl\":57000", "\"startMl\":null"),
                first.RowJson.Replace("\"endMl\":54000,", ""),
                first.RowJson.Replace("\"startMs\":90000", "\"startMs\":\"90000\"") })
            {
                test(first.RowJson != bad && ObservationOfferedRow.TryCreate(first.Uid, first.RecordRevision, bad,
                    ObservationAckLane.Observation, id.Binding, out _) == null, "invalid line never offered");
            }
            var damaged = path + ".corrupt";
            var snapshot = File.ReadAllText(path);
            File.WriteAllText(damaged, snapshot.Replace("startGapMs", "otherGapMs"));
            var invalid = new ObservationLedgerStore(damaged); invalid.Load();
            test(invalid.IsFailedClosed && invalid.EntryCount == 0, "corrupt reload fails closed");
        }
        test(facts.All(r => r.GetProperty("complete").GetBoolean() == (mode != "dry")), "legacy completeness independent");
        foreach (var row in facts)
        {
            var obs = row.GetProperty("observation"); var line = obs.GetProperty("lineV1");
            int start = line.GetProperty("startMs").GetInt32();
            test(obs.GetProperty("version").GetInt32() == 2 && Encoding.UTF8.GetByteCount(obs.GetRawText()) <= 2048
                && line.GetProperty("sessionType").GetString() == type && start >= lapMs && (mode != "swap" || start != 180000)
                && line.GetProperty("endMs").GetInt32() == start + lapMs && line.GetProperty("regime").GetString() == "free"
                && (mode == "dry" ? !line.TryGetProperty("startMl", out _) && !line.TryGetProperty("endMl", out _)
                    : line.GetProperty("startMl").GetInt32() - line.GetProperty("endMl").GetInt32() == 3000), "passage " + start);
        }
        using var restart = Open();
        int bypass = 0;
        var frame = V3PayloadFixtureTests.BuildMinimalFrame();
        if (chain) frame.Source = new V3Source { ConnectorVersion = "0.7.6.12", SimHubVersion = "9.3.1" };
        frame.TransportSessionId = "simhub-" + rideId.ToString("x32");
        if (mode == "legacy") frame.Source = new V3Source { ConnectorVersion = "0.7.6.11" };
        frame.Identity.CurrentDriverId = mode == "swap" ? "driver-b" : "driver-a";
        frame.Identity.CurrentDriverName = mode == "swap" ? "Driver B" : "Driver A";
        frame.Identity.CarId = "car"; frame.Identity.TrackId = 42; frame.Identity.TrackName = "Track É"; frame.Identity.TrackConfig = "GP";
        frame.Session.SessionType = type; frame.Session.ObservedSessionId = session;
        frame.Session.IsInCar = true; frame.Session.SessionTimeSeconds = (rounds + 1) * 90;
        frame.Timing.CompletedLaps = rounds + 1;
        frame.Track.OnPitRoad = false; frame.Track.LapDistancePct = 0;
        frame.PitService = new V3PitService(); frame.RaceState.Incidents = 0;
        frame.Timing.CurrentLapElapsedSeconds = 0; frame.Timing.LastLapTimeSeconds = frame.Timing.BestLapTimeSeconds = 90;
        frame.Fuel = new V3Fuel { FuelLitres = mode == "dry" ? (double?)null : 60 - (rounds + 1) * 3 };
        frame.CapturedAt = now.ToString("o"); frame.Sequence = 0;
        var endpoint = new Uri("https://synthetic.invalid/ingest");
        string Core()
        {
            frame.Sequence++;
            if (chain) frame.CapturedAt = DateTime.UtcNow.ToString("o");
            return V3PayloadFixtureTests.Serialize(frame);
        }
        if (mode == "legacy")
        {
            var sender = new MeasurementSender(box, client, () => ConnectorCapabilities.Implemented().ToJson(), null);
            var due = box.Due(now, 20, 20);
            test(due.Laps.Count >= rounds + 1 && !File.Exists(path), "opt-out retained legacy laps only");
            for (int i = 0; i < 5 && !box.Due(now, 20, 20).IsEmpty; i++)
                await restart.SendAsync(Core, endpoint, id, now, null, async () => {
                    using var request = new HttpRequestMessage(HttpMethod.Post, endpoint);
                    request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", id.Token);
                    using var response = await MeasurementSender.LaunchLegacyV3(client, request, new WearLaunchGate(), sender,
                        Core, b => b, 24000, now, CancellationToken.None, out var plan);
                    box.ApplyAck(MeasurementAckParser.Parse(await response.Content.ReadAsStringAsync(), plan.Batch), now);
                }, CancellationToken.None);
            test(box.Due(now, 20, 20).IsEmpty && receiver.Posts.All(b => !b.Contains("\"observation\":") && !b.Contains("lineV1"))
                && due.Laps.All(e => receiver.Posts.Count(b => b.Contains(e.RowJson)) == 1), ".11 legacy POST and ACK");
            Export();
            return;
        }
        bool stream = false;
        async Task Send(Func<string,string> finalize = null)
        {
            int before = receiver.Posts.Count;
            await restart.SendAsync(Core, endpoint, id, now, finalize,
                () => { bypass++; return Task.CompletedTask; }, CancellationToken.None);
            // Wait outside the HTTP attempt, before building the next core.
            if (stream && receiver.Posts.Count != before)
            {
                var post = receiver.Posts.Skip(before).Single();
                Console.WriteLine("WIRE:" + Convert.ToBase64String(Encoding.UTF8.GetBytes(post)));
                if (Console.ReadLine() != "next") throw new EndOfStreamException("linechain stopped");
            }
        }
        Publish(Ready); optIn = false; await Send(); optIn = true;
        clock += ObservationReadinessCache.TtlMilliseconds; await Send();
        Publish(Ready.Replace("[1,2]", "[1]")); await Send();
        test(receiver.Posts.All(b => !b.Contains("\"observation\":")) && Disk().Select(e => e.RowJson).SequenceEqual(disk.Select(e => e.RowJson)), "opt-out TTL schema downgrade preserve bytes");
        receiver.Posts.Clear();
        stream = chain && Environment.GetEnvironmentVariable("LINE_V1_STREAM") == "1";
        Publish(Ready);
        bool revoked = false;
        await Send(body => { revoked = true; Publish(Old); return body; });
        test(revoked && receiver.Posts.All(b => !b.Contains("\"lineV1\":")) && Disk().Count(e => e.RowJson.Contains("\"lineV1\":")) == facts.Length, "downgrade after plan before HTTP");
        Publish(receiver.Grant);
        if (mode == "race")
        {
            receiver.LoseNextAck = true;
            var before = Disk();
            await Send();
            test(receiver.Unacknowledged?.Contains("\"lineV1\":") == true && before.Length == rounds
                && Disk().Select(e => e.RowJson).SequenceEqual(before.Select(e => e.RowJson)), "202 without ACK preserves all UIDs and evidence");
            now = now.AddHours(1);
        }
        for (int i = 0; i < 10 && Disk().Length > 0; i++) await Send();
        test(Disk().Length == 0 && disk.All(e => receiver.Posts.Count(b => b.Contains(e.RowJson)) == 1), "restart exact POST plus ACK, pending=" + Disk().Length + " bypass=" + bypass);
        Export();
        var stale = cache.BeginRequest(id);
        await restart.TransitionAsync(_ => Task.FromResult(new ObservationProducerIdentity("new", new ObservationPairingBinding(Device, Owner, 2, true))), CancellationToken.None);
        cache.Publish(stale, 202, Ready);
        var tick = new TelemetrySample(); restart.BindSample(tick, Context);
        test(!tick.LineV1Enabled, "stale rebind");

        void Export()
        {
            int index = 0;
            foreach (var body in receiver.Posts)
            {
                int size = Encoding.UTF8.GetByteCount(body);
                test(size <= 24000 && JsonDocument.Parse(body).RootElement.GetProperty("lapSummaries").GetArrayLength() <= 3, "POST bytes=" + size);
                if (!string.IsNullOrEmpty(fixtures))
                {
                    Directory.CreateDirectory(fixtures);
                    File.WriteAllText(Path.Combine(fixtures, mode + "-" + (++index) + ".json"), body);
                }
            }
        }
    }
}
