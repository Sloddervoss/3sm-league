// Compiled by visitguard.py with production members and existing diagnostics fixtures.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;

namespace SimHub.Logging { static class Current {
    public static void Warn(string message) => Console.WriteLine(message);
    public static void Info(string message) { }
} }

class EnduranceConnectorPlugin
{
    // HOST METHODS
    const string ProductionRelayBaseUrl = "https://relay.invalid:8443/functions/v1";
    const string V3IngestFunction = "simhub-ingest-v3";
    const int MaxPayloadBytes = 24000;
    readonly object _settingsGate = new(), _sendGate = new();
    readonly WearLaunchGate _wearLaunch = new();
    readonly TyreSnapshotTracker _tyreTracker = new();
    ObservationReadinessCache _observationReadiness;
    readonly Task _activeSend = null, _activePairing = null;
    int _ending, _pairingBusy = 0;
    bool UpdateRequired = false;
    string _deviceToken = Token;
    ObservationProducerHost _observationHost;
    void DisposeDiagnostics() { }
    void EndMeasurementSession(string reason) => throw new InvalidOperationException();
    readonly ConnectorSettings Settings = new() { UseCentralRelay = true, DeviceId = Device,
        BoundOwnerUserId = Owner, ObservationPairingGeneration = 1, ObservationPairingGenerationKnown = true };
    readonly string dir = Directory.CreateDirectory(Guid.NewGuid().ToString("N")).FullName;
    readonly Relay relay = new();
    readonly DateTime now = new(2026, 10, 31, 10, 0, 0, DateTimeKind.Utc);
    PitVisitDelivery Open() => new(dir, relay, () => 0, () => now);
    bool cleanBeforeSave, fencedBeforeSave;
    void SaveCommonSettings(string file, ConnectorSettings settings)
    {
        var path = Path.Combine(dir, "pit-visits-v1.bin");
        cleanBeforeSave = _visitDelivery.Pending == 0 && !File.Exists(path);
        fencedBeforeSave = File.Exists(path + ".revoke") && new FileInfo(path + ".revoke").Length == 1;
        File.WriteAllText(Path.Combine(dir, file), MeasurementJson.Serialize(settings));
    }
    static int failures;
    static void Check(string name, bool pass)
    {
        Console.WriteLine((pass ? "PASS " : "FAIL ") + name);
        if (!pass) failures++;
    }
    static int Main()
    {
        foreach (bool mixed in new[] { false, true })
            foreach (string edit in new[] { "none", "off", "cycle", "at-launch", "late-off", "fresh" })
                new EnduranceConnectorPlugin().Post(mixed, edit);
        foreach (string mode in new[] { "restart", "stop-race", "off", "upgrade", "edit-off" })
            new EnduranceConnectorPlugin().Journal(mode);
        foreach (var scenario in new[] { "lease-off", "lease-reset", "end-off", "end-before", "end-edit", "late", "io", "retry", "writer-retry" })
            new EnduranceConnectorPlugin().Revocation(scenario);
        return failures;
    }
    MeasurementOutbox _measurementOutbox;
    ObservationProducerHost Host(HttpClient http, bool mixed, ObservationReadinessCache cache = null) =>
        _observationHost = new ObservationProducerHost(_measurementOutbox = new MeasurementOutbox(Path.Combine(dir, "box")) { WearLaunch = _wearLaunch },
            new MeasurementIdFactory(), new ObservationProducerIdentity(Token, Settings.ObservationBinding()),
            () => Settings.ObservationOptIn, () => mixed, f => new ObservationLedgerStore(Path.Combine(dir, "ledger"), f),
            new VisitTransport(this, new HttpObservationSendTransport(http, 16384)), () => "{}", new MeasurementLimits(),
            () => now, null, _observationReadiness = cache, i => Settings.UseCentralRelay && i.Token == _deviceToken
                && ObservationBindingFence.SameBinding(i.Binding, Settings.ObservationBinding()));

    void Post(bool mixed, string edit)
    {
        using var http = new HttpClient(relay, false);
        using var host = Host(http, mixed);
        _visitVersion = typeof(EnduranceConnectorPlugin).Assembly.GetName().Version.ToString();
        using var delivery = _visitDelivery = Open();
        RefreshVisitAuthority(host.Snapshot());
        if (edit == "fresh") Edit();
        var frame = PitVisitLearnerTests.Replay("old", _ => throw new Exception("unexpected reservation"),
            visitConsent: _wearLaunch.VisitConsent);
        var ids = new MeasurementIdFactory();
        if (mixed && !_measurementOutbox.Enqueue(new MeasurementEventRecord {
            EventUid = ids.NewEventUid(), EventId = ids.NextEventLabel(), Kind = "pit_entry",
            SegmentId = "seg-a", ObservedSessionId = "session-a", ObservedAtUtc = now.AddSeconds(-1), RecordRevision = 1,
            Evidence = new TyreEvidence("wear_channels", new[] { "wear_percent" }, "test"), Confidence = 0.4
        }, out var reason)) throw new Exception(reason);
        void Edit() {
            UpdateSettings(s => s.ObservationPreference = false);
            if (edit != "off" && edit != "late-off") UpdateSettings(s => s.ObservationPreference = true);
        }
        if (edit == "off" || edit == "cycle") Edit();
        bool late = false, legacy = false;
        string FinalizeBody(string body) {
            if ((edit == "at-launch" || edit == "late-off") && !late) { late = body.Contains("\"pitVisits\":["); Edit(); }
            return body;
        }
        var identity = host.Snapshot();
        string Core() => SerializePermittedTelemetry(frame, identity);
        relay.Respond(202, Grant);
        host.SendAsync(Core, new Uri(Url), identity, now, FinalizeBody, async () => {
            legacy = true;
            using var request = new HttpRequestMessage(HttpMethod.Post, Url);
            using var response = await MeasurementSender.LaunchLegacyV3(http, request, _wearLaunch, null,
                Core, FinalizeBody, MaxPayloadBytes, now, CancellationToken.None, out var plan);
        }, CancellationToken.None).Wait();
        var sent = Encoding.UTF8.GetString(relay.Bodies.Single());
        Check((mixed ? "ready " : "legacy ") + edit, legacy == (!mixed || edit == "off" || edit == "late-off")
            && sent.Contains("sim-sub12345-s2") && sent.Contains("\"pitVisits\":[") == (edit == "none" || edit == "fresh")
            && !sent.Contains("VisitConsent") && (legacy || sent.Contains("pit_entry"))
            && ((edit != "at-launch" && edit != "late-off") || late));
    }

    void Revocation(string scenario)
    {
        var path = Path.Combine(dir, "pit-visits-v1.bin");
        using (var seed = Open()) {
            seed.UpdateAuthority(Key, true, Url, Token);
            seed.ObserveResponse(Key, Grant);
            if (!seed.Enqueue(Key, Body())) throw new Exception("seed");
        }
        using var holder = scenario.StartsWith("end-") || scenario == "writer-retry" ? null : Open();
        holder?.UpdateAuthority(Key, true, Url, Token);
        holder?.ObserveResponse(Key, Grant);
        var late = new TaskCompletionSource<HttpResponseMessage>();
        if (scenario == "late") {
            relay.Reply = () => late.Task;
            holder.Pump();
            if (!SpinWait.SpinUntil(() => relay.Bodies.Count == 1, 2000)) throw new TimeoutException();
        }
        if (scenario == "lease-reset" || scenario == "io") {
            Settings.ObservationPairingGeneration = null;
            Settings.ObservationPairingGenerationKnown = false;
        }
        var cache = new ObservationReadinessCache(() => 0);
        using var http = new HttpClient(relay, false);
        using var host = Host(http, false, cache);
        var id = host.Snapshot();
        using var current = _visitDelivery = Open();
        RefreshVisitAuthority(id);
        ObserveVisitResponse(BeginVisitRequest(id.Binding), 202, Grant);
        if (!Settings.ObservationPairingGeneration.HasValue) {
            if (scenario == "io") {
                File.Delete(path + ".revoke");
                Directory.CreateDirectory(path + ".revoke");
            }
            host.ObserveIngestAsync(id, cache.BeginRequest(id), 202, Grant, CommitProspectiveObservation, CancellationToken.None).Wait();
            if (scenario == "io") {
                Check("failed fence blocks generation", !Settings.ObservationPairingGeneration.HasValue && !File.Exists(Path.Combine(dir, "ConnectorSettings")));
                Directory.Delete(path + ".revoke");
                UpdateSettings(s => s.ObservationPreference = false);
            } else Check("durable before generation save", Settings.ObservationPairingGeneration == 1 && fencedBeforeSave);
        } else if (scenario == "retry" || scenario == "writer-retry") {
            File.Delete(path + ".revoke");
            Directory.CreateDirectory(path + ".revoke");
            UpdateSettings(s => s.ObservationPreference = false);
            UpdateSettings(s => s.ObservationPreference = true);
            Check("failed fence excludes opt-in", !Settings.ObservationOptIn);
            Directory.Delete(path + ".revoke");
            UpdateSettings(s => s.ObservationPreference = true);
            Check("opt-in after durable retry", Settings.ObservationOptIn);
            Check(scenario + " needs fresh grant", !current.Enqueue(Key, Body(Device)));
            ObserveVisitResponse(BeginVisitRequest(id.Binding), 202, Grant);
            if (holder == null) {
                Check("writer resumes without restart", current.Enqueue(Key, Body(Device)));
                relay.Respond(200, Ack(Device)); PumpVisits(); current.Work.Wait();
                Check("only fresh visit delivered", current.Pending == 0 && relay.Bodies.Count == 1
                    && Encoding.UTF8.GetString(relay.Bodies.Single()) == Body(Device));
            } else Check("non-writer stays fenced", !current.Enqueue(Key, Body(Device)));
        } else {
            void Stop() { if (!Task.Run(End).Wait(3000)) throw new TimeoutException(); }
            UpdateSettings(s => {
                if (scenario == "end-before") Stop();
                if (scenario != "end-edit") s.ObservationPreference = false;
                if (scenario == "end-off" || scenario == "end-edit") Stop();
            });
            if (scenario.StartsWith("end-")) Check(scenario + " settled", host.Settlement.Wait(3000));
            UpdateSettings(s => s.ObservationPreference = true);
        }
        if (scenario == "late") {
            late.SetResult(new HttpResponseMessage(HttpStatusCode.Conflict));
            holder.Work.Wait();
        }
        if (holder != null && scenario != "lease-reset") {
            holder.Pump(); holder.Work.Wait();
            Check(scenario + " holder fenced", !holder.Enqueue(Key, Body(Device)) && relay.Bodies.Count == (scenario == "late" ? 1 : 0));
        }
        holder?.Dispose(); current.Dispose(); host.Dispose();
        var restart = new EnduranceConnectorPlugin();
        using var nextHttp = new HttpClient(restart.relay, false);
        using var nextHost = restart.Host(nextHttp, false);
        using var next = restart._visitDelivery = new PitVisitDelivery(dir, restart.relay, () => 0, () => now);
        var fresh = nextHost.Snapshot();
        restart.RefreshVisitAuthority(fresh);
        restart.ObserveVisitResponse(restart.BeginVisitRequest(fresh.Binding), 202, Grant);
        restart.relay.Respond(200, Ack()); restart.PumpVisits(); next.Work.Wait();
        Check(scenario + " replay", restart.relay.Bodies.Count == (scenario == "end-edit" ? 1 : 0));
        Check(scenario + " new enqueue", next.Enqueue(Key, Body(Device)));
        restart.relay.Respond(200, Ack(Device)); restart.PumpVisits(); next.Work.Wait();
        Check(scenario + " new receipt", next.Pending == 0 && Encoding.UTF8.GetString(restart.relay.Bodies.Last()) == Body(Device));
    }

    void Journal(string mode)
    {
        using (var seed = Open()) {
            seed.UpdateAuthority(Key, true, Url, Token);
            seed.ObserveResponse(Key, Grant);
            if (!seed.Enqueue(Key, Body())) throw new Exception("seed");
        }
        bool recover = mode == "restart" || mode == "stop-race";
        if (!recover) {
            Settings.ObservationPairingGeneration = null;
            Settings.ObservationPairingGenerationKnown = false;
            Settings.ObservationPreference = mode != "off";
        }
        var cache = new ObservationReadinessCache(() => 0);
        using var http = new HttpClient(relay, false);
        using var host = Host(http, false, cache);
        var id = host.Snapshot();
        _visitVersion = typeof(EnduranceConnectorPlugin).Assembly.GetName().Version.ToString();
        using var delivery = _visitDelivery = Open();
        RefreshVisitAuthority(id);
        if (mode == "edit-off") UpdateSettings(s => s.ObservationPreference = false);
        if (!Settings.ObservationOptIn) {
            Check(mode + " immediate purge", delivery.Pending == 0);
            UpdateSettings(s => s.ObservationPreference = true);
        }
        if (!recover) {
            host.ObserveIngestAsync(id, cache.BeginRequest(id), 202, Grant, CommitProspectiveObservation, CancellationToken.None).Wait();
            id = host.Snapshot();
            Check(mode + " generation reset", cleanBeforeSave && id.Binding.IsComplete && id.Binding.PairingGeneration == 1 && delivery.Pending == 0);
            RefreshVisitAuthority(id);
        }
        PumpVisits(); delivery.Work.Wait();
        Check(mode + " dormant", relay.Bodies.Count == 0);
        if (mode == "stop-race") {
            Task stop;
            lock (_visitGate) {
                stop = Task.Run(End);
                if (!SpinWait.SpinUntil(() => Volatile.Read(ref _ending) != 0, 5000)) throw new TimeoutException();
                RefreshVisitAuthority(id);
            }
            stop.Wait();
            using var next = Open();
            Check(mode + " recovered", next.Pending == 1);
            return;
        }
        relay.Respond(200, Ack());
        ObserveVisitResponse(BeginVisitRequest(id.Binding), 202, Grant);
        PumpVisits(); delivery.Work.Wait();
        Check(mode + " fresh grant", relay.Bodies.Count == (recover ? 1 : 0) && delivery.Pending == 0
            && (!recover || Encoding.UTF8.GetString(relay.Bodies.Single()) == Body()));
    }
}
