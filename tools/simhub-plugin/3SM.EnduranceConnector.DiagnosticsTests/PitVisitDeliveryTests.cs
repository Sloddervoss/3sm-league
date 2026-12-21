using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;

internal static class PitVisitDeliveryTests
{
    const string Device = "18a9a9ee-1b7c-4c7f-8d21-e97800cb72c2", Owner = "18a9a9ee-1b7c-4c7f-8d21-e97800cb72c3";
    const string Key = Device + "/" + Owner + "/1", Url = "https://relay.invalid:8443/functions/v1/simhub-ingest-v3";
    const string Epoch = "2026-10-30T00:00:00.123456Z", Uid = "8c90b6c5-adfc-4a26-9f12-7769add1f76c";
    static readonly string Token = Guid.NewGuid().ToString("N");
    static readonly string Grant = System.Text.Json.JsonSerializer.Serialize(new { accepted = true, observation = new {
        enabled = true, available = true, mode = "on", policy = new { captureAllowed = true, policyVersion = 1 },
        identity = new { deviceId = Device, ownerUserId = Owner }, pitVisitsV1 = new { policyUpdatedAt = Epoch } } });
    // Frozen C# capture serializer output; surrounding whitespace detects reserialization.
    const string WireBody = """
        {"carId":"car-mercedes-gt3","connectorVersion":"0.8.0.0","currentDriverId":"user-jaimy","entry":{"capturedAt":"2026-10-31T09:14:10.123456Z","lapDistancePct":0.905,"onPitRoad":true,"sessionTimeSeconds":591},"exit":{"capturedAt":"2026-10-31T09:15:00.123456Z","lapDistancePct":0.065,"onPitRoad":false,"sessionTimeSeconds":641},"isInCar":true,"isStartSequence":false,"jumped":false,"laneSeconds":50,"observedSessionId":"sim-sub12345-s2","playerCarIdx":0,"policyUpdatedAt":"2026-10-30T00:00:00.123456Z","policyVersion":1,"revision":1,"segmentId":"seg-0123456789ab","sessionState":"racing","sessionType":"Race","skipped":null,"standingSeconds":10,"stretchSeconds":16,"trackConfig":"Full Course","trackId":42,"transportSessionId":"simhub-0123456789abcdef0123456789abcdef","visitUid":"8c90b6c5-adfc-4a26-9f12-7769add1f76c"}
        """;
    static string Body(string visitUid = Uid) => " \n" + WireBody.Replace(Uid,visitUid) + "\r\n";
    static string Ack(string uid = Uid) => System.Text.Json.JsonSerializer.Serialize(new { stored = true, visitUid = uid, revision = 1, result = "duplicate" });
    sealed class Relay : HttpMessageHandler
    {
        internal readonly List<byte[]> Bodies = new();
        internal bool Correct = true;
        internal Func<Task<HttpResponseMessage>> Reply = () => throw new IOException();
        internal void Respond(int status, string json) => Reply = () => Task.FromResult(new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
        {
            Correct &= req.Method == HttpMethod.Post && req.RequestUri.AbsoluteUri == Url.Replace("ingest-v3", "pit-visits-v1")
                && req.Headers.Authorization.ToString() == "Bearer " + Token && req.Content.Headers.ContentType.MediaType == "application/json";
            Bodies.Add(await req.Content.ReadAsByteArrayAsync());
            return await Reply();
        }
    }
    public static int Run(Action<string,bool,string> check)
    {
        int passed = 0;
        void Test(string name, bool ok) { check("visitnet_" + name, ok, name); if (ok) passed++; }
        string dir = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"));
        long ms = 0;
        var now = new DateTime(2026,10,31,10,0,0,DateTimeKind.Utc);
        var relay = new Relay();
        PitVisitDelivery Open() => new PitVisitDelivery(dir, relay, () => ms, () => now);
        void Ready(PitVisitDelivery d) { d.UpdateAuthority(Key,true,Url,Token); d.ObserveResponse(Key,Grant); }
        void Send(PitVisitDelivery d) { ms += 300000; Ready(d); d.Pump(); if (!d.Work.Wait(3000)) throw new TimeoutException(); }
        try
        {
            using (var d = Open())
            {
                Ready(d);
                Test("policy", d.PolicyVersion == 1 && d.PolicyUpdatedAt == Epoch);
                ms = 60000; Test("ttl", d.PolicyVersion == 0 && !d.Enqueue(Key,Body()));
                Ready(d); d.ObserveResponse(Key,Grant.Replace(Device,Owner)); Test("foreign", d.PolicyVersion == 0);
                Ready(d); d.ObserveResponse(Key,Grant.Replace("pitVisitsV1","disabled")); Test("missing", d.PolicyVersion == 0);
                Ready(d); Test("private", !d.Enqueue(Key,Body().Replace("{\"carId", "{\"token\":\"" + Token + "\",\"carId")) && !d.Enqueue(Key,Body()+new string(' ',4096)));
                Test("commit", d.Enqueue(Key,Body()) && !d.Enqueue(Key,Body().Replace("jaimy","other")));
                Send(d); Test("lost", d.Pending == 1 && relay.Bodies.Count == 1);
                d.Pump(); d.Work.Wait(); Test("backoff", relay.Bodies.Count == 1);
            }
            Test("no_secret", Directory.GetFiles(dir,"*",SearchOption.AllDirectories).All(f => !Encoding.UTF8.GetString(File.ReadAllBytes(f)).Contains(Token)));
            var shared = Path.Combine(dir, "shared");
            PitVisitDelivery Shared() => new PitVisitDelivery(shared, relay, () => ms, () => now);
            using (var owner = Shared())
            using (var other = Shared())
            {
                Ready(owner);
                Test("other_seed", owner.Enqueue(Key, Body()));
                long oldGrant = owner.GrantGeneration;
                Test("other_durable", other.PurgeRevoked());
                Test("other_duplicate_fenced", !owner.Enqueue(Key, Body()));
                owner.ObserveResponse(Key, Grant, oldGrant);
                Test("other_late_grant", owner.PolicyVersion == 0 && owner.Pending == 0);
                Ready(owner);
                Test("other_new", owner.Enqueue(Key, Body(Device)));
                using (var busy = new FileStream(Path.Combine(shared, "pit-visits-v1.bin.revoke"), FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                    Test("busy_not_success", !other.PurgeRevoked());
                other.Dispose();
                Test("closed_not_success", !other.PurgeRevoked());
            }
            using (var fresh = Shared()) Test("busy_restart", fresh.Pending == 0 && fresh.PolicyVersion == 0);
            using (var d = Open())
            {
                d.UpdateAuthority(Key,true,Url,Token); d.Pump(); d.Work.Wait(); Test("renegotiate",relay.Bodies.Count == 1 && d.Pending == 1);
                relay.Respond(202,Ack()); Send(d); Test("not202",d.Pending == 1 && relay.Bodies.Count == 2);
                foreach (var bad in new [] { Ack(Device), Ack().Replace("true","1"), Ack().Replace("1,\"result", "1.000000000000000001,\"result"),
                    Ack().Replace("{","{\"stored\":false,"), Ack().Replace("{","{\"extra\":true,"), Ack()+new string(' ',4096), Ack()+"!" })
                { relay.Respond(200,bad); Send(d); }
                Test("strict", d.Pending == 1 && relay.Bodies.Count == 9);
                relay.Respond(200,Ack()); Send(d);
                Test("exact",relay.Correct && d.Pending == 0 && relay.Bodies.Count == 10 && relay.Bodies.All(b => b.SequenceEqual(Encoding.UTF8.GetBytes(Body()))));
                d.Enqueue(Key,Body()); d.Enqueue(Key,Body(Device)); relay.Respond(409,"{\"error\":\"visit_conflict\"}"); Send(d);
                relay.Respond(200,Ack(Device).Replace("duplicate","inserted")); Send(d); Test("isolate",d.Pending == 0 && relay.Bodies.Count == 12);
                d.Enqueue(Key,Body(Owner)); var response = new TaskCompletionSource<HttpResponseMessage>(); relay.Reply = () => response.Task;
                d.Pump(); SpinWait.SpinUntil(() => relay.Bodies.Count == 13,2000); d.Pump(); ms += 60000;
                response.SetResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Ack(Owner)) }); d.Work.Wait();
                Test("late",d.Pending == 1 && relay.Bodies.Count == 13);
                Ready(d); d.ObserveResponse(Key,Grant.Replace("123456","123457")); Test("epoch",d.Pending == 0);
                Ready(d); d.Enqueue(Key,Body()); d.UpdateAuthority(Key,false,Url,Token); Test("optout",d.PolicyVersion == 0 && d.Pending == 0);
            }
            using (var d = Open()) { Ready(d); Test("purged",d.Pending == 0); d.Enqueue(Key,Body()); }
            using (var d = Open()) { d.UpdateAuthority(Key+"0",true,Url,Token); d.ObserveResponse(Key,Grant); Test("generation", d.Pending == 0 && d.PolicyVersion == 0); }
            using (var d = Open()) { Ready(d); d.Enqueue(Key,Body()); }
            now = now.AddDays(10);
            using (var d = Open()) { Test("retention",d.Pending == 0); }
            now = now.AddDays(-10);
            using (var d = new PitVisitDelivery(Path.Combine(dir,"blocked"),relay,()=>ms,()=>now)) { Ready(d); d.UpdateAuthority(Key,true,Url.Replace("https:","http:"),Token); d.ObserveResponse(Key,Grant); Test("https",d.PolicyVersion == 0); }
            File.WriteAllText(Path.Combine(dir,"file"),"x");
            using (var d = new PitVisitDelivery(Path.Combine(dir,"file"),relay,()=>ms,()=>now)) { Ready(d); Test("disk",!d.Enqueue(Key,Body())); }
            int calls = relay.Bodies.Count;
            int host = Environment.CurrentManagedThreadId;
            using (var d = new PitVisitDelivery(dir,relay,()=>Environment.CurrentManagedThreadId == host ? ms : ms + 60000,()=>now))
            {
                Ready(d); d.Enqueue(Key,Body()); d.Pump(); d.Work.Wait();
                Test("launch_ttl", relay.Bodies.Count == calls && d.Pending == 1);
            }
            using (var d = Open())
            {
                d.UpdateAuthority(Key,true,Url.Replace("8443","8444"),Token); d.ObserveResponse(Key,Grant);
                Test("origin", d.Pending == 0 && d.PolicyVersion == 1);
                Ready(d); d.Enqueue(Key,Body()); relay.Respond(426,"{}"); Send(d);
                calls++;
                Test("hold", d.Pending == 1 && d.PolicyVersion == 0 && relay.Bodies.Count == calls);
                Ready(d); d.ObserveResponse(Key,Grant.Replace("true,\"policyVersion","false,\"policyVersion"));
                Test("denied",d.Pending == 0 && d.PolicyVersion == 0);
                Ready(d); d.ObserveResponse(Key,Grant.Replace("2026-10-30","2026-02-30")); Test("calendar",d.PolicyVersion == 0);
                Ready(d); d.ObserveResponse(Key,Grant.Replace("{\"accepted", "{\"accep\\u0074ed\":false,\"accepted")); Test("duplicate_key", d.PolicyVersion == 0);
                Ready(d); d.Enqueue(Key,Body());
            }
            var delayed = new TaskCompletionSource<HttpResponseMessage>(); relay.Reply = () => delayed.Task;
            using (var d = new PitVisitDelivery(dir,relay,()=>ms,()=>now,50))
            {
                Send(d); Send(d);
                Test("deadline",d.Pending == 1 && relay.Bodies.Count == calls+1);
            }
            using (var d = Open())
            {
                Ready(d); delayed.SetResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Ack()) });
                Test("post_dispose",d.Pending == 1);
                var journal = Path.Combine(dir,"pit-visits-v1.bin");
                var committed = File.ReadAllBytes(journal);
                Directory.CreateDirectory(journal+".tmp");
                Test("atomic_failure",!d.Enqueue(Key,Body(Device)) && File.ReadAllBytes(journal).SequenceEqual(committed));
                Directory.Delete(journal+".tmp");
            }
            using (var d = Open())
            {
                Ready(d); Test("recover_commit",d.Pending == 1);
                for (int i=0; i<64; i++) d.Enqueue(Key, Body(Guid.NewGuid().ToString("D")));
                Test("capacity",d.Pending == 64 && !d.Enqueue(Key,Body(Device)));
                relay.Respond(409,"{\"error\":\"visit_conflict\"}"); Send(d);
                Test("capacity_blocked", d.Pending == 63);
            }
            var fullPath = Path.Combine(dir,"pit-visits-v1.bin");
            var before = File.ReadAllBytes(fullPath);
            using (var d = Open())
            {
                Ready(d);
                Directory.CreateDirectory(fullPath + ".tmp");
                Test("capacity_rollback", !d.Enqueue(Key,Body(Device)) && d.Pending == 63
                    && File.ReadAllBytes(fullPath).SequenceEqual(before));
                Directory.Delete(fullPath + ".tmp");
            }
            var expiryDir = Directory.CreateDirectory(Path.Combine(dir,"expiry")).FullName;
            var expiryPath = Path.Combine(expiryDir,"pit-visits-v1.bin");
            File.Copy(fullPath, expiryPath);
            var later = now;
            using (var d = new PitVisitDelivery(expiryDir,relay,()=>ms,()=>later))
            {
                Ready(d);
                later = now.AddDays(1);
                Directory.CreateDirectory(expiryPath + ".tmp");
                Test("capacity_expiry", !d.Enqueue(Key,Body(Device).Replace("2026-10-31", "2026-11-01"))
                    && d.Pending == 0 && !File.Exists(expiryPath));
            }
            // Inspect the durable journal during admission's readiness checks.
            // Reclaiming a blocked slot must not publish a prune-only snapshot.
            bool intermediate = false;
            long InspectClock()
            {
                intermediate |= !File.ReadAllBytes(fullPath).SequenceEqual(before);
                return ms;
            }
            using (var d = new PitVisitDelivery(dir,relay,InspectClock,()=>now))
            {
                Ready(d);
                Test("capacity_atomic", d.Enqueue(Key,Body(Device)) && !intermediate && d.Pending == 64);
            }
            using (var d = Open())
            {
                Ready(d);
                Test("capacity_restart", d.Pending == 64 && d.Enqueue(Key,Body(Device)));
                d.UpdateAuthority(null,false,null,null);
            }
            using (var d = Open())
            {
                Ready(d); Test("unpair",d.Pending == 0);
                d.Enqueue(Key,Body()); d.Enqueue(Key,Body(Device));
                relay.Respond(422,"{\"error\":\"visit_out_of_window\"}"); Send(d);
                Test("window_only",d.Pending == 1 && d.PolicyVersion == 1);
            }
            using (var d = Open())
            {
                relay.Respond(200,Ack(Device)); Send(d);
                Test("window_restart",d.Pending == 0 && relay.Bodies.Last().SequenceEqual(Encoding.UTF8.GetBytes(Body(Device))));
                d.Enqueue(Key,Body(Owner)); d.Enqueue(Key,Body(Device));
                relay.Respond(403,"{\"error\":\"other\"}"); Send(d);
                Test("ambiguous_forbidden",d.PolicyVersion == 0 && d.Pending == 2);
                ms += 300000; Ready(d);
                long pre403 = d.GrantGeneration;
                relay.Respond(403,"{\"error\":\"policy_denied\"}"); d.Pump(); d.Work.Wait();
                Test("revoked",d.PolicyVersion == 0 && d.Pending == 0);
                d.ObserveResponse(Key,Grant,pre403);
                Test("pre403_grant",d.PolicyVersion == 0 && !d.Enqueue(Key,Body()));
                d.ObserveResponse(Key,Grant,d.GrantGeneration);
                Test("fresh_grant",d.PolicyVersion == 1);
            }
            const string update = "{\"error\":\"connector_update_required\"}";
            const string current = "0.10.0.0";
            var newer = Body(Device).Replace("0.8.0.0",current);
            void Upgrade(PitVisitDelivery d)
            {
                d.UpdateAuthority(Key,true,Url,Token);
                d.ObserveResponse(Key,Grant,d.GrantGeneration,current);
            }
            using (var d = Open())
            {
                Upgrade(d); Test("revoked_restart",d.Pending == 0);
                d.Enqueue(Key,Body()); d.Enqueue(Key,newer);
            }
            using (var d = Open())
            {
                Upgrade(d); var generation = d.GrantGeneration;
                relay.Respond(426,update); d.Pump(); d.Work.Wait();
                Test("old_version",d.PolicyVersion == 1 && generation == d.GrantGeneration && d.Pending == 1);
            }
            using (var d = Open())
            {
                Upgrade(d); var generation = d.GrantGeneration;
                d.Pump(); d.Work.Wait();
                Test("current_hold",d.Pending == 1 && d.PolicyVersion == 0 && relay.Bodies.Last().SequenceEqual(Encoding.UTF8.GetBytes(newer)));
                d.ObserveResponse(Key,Grant,generation,current);
                Test("pre426_grant",d.PolicyVersion == 0);
                calls = relay.Bodies.Count; Upgrade(d); d.Pump(); d.Work.Wait();
                Test("version_backoff",relay.Bodies.Count == calls);
                ms += 300000; Upgrade(d); relay.Respond(200,Ack(Device)); d.Pump(); d.Work.Wait();
                Test("version_retry",d.Pending == 0 && relay.Bodies.Count == calls+1 && relay.Bodies.Last().SequenceEqual(Encoding.UTF8.GetBytes(newer)));
                d.Enqueue(Key,Body(Owner)); relay.Respond(426,"{}"); d.Pump(); d.Work.Wait();
                Test("unproven_upgrade",d.Pending == 1 && d.PolicyVersion == 0);
            }
            using (var d = Open())
            {
                d.UpdateAuthority(null,false,null,null);
                Test("unknown_preserved",d.Pending == 1);
                d.PurgeRevoked(); Test("explicit_off",d.Pending == 0);
            }
            var stuck = new TaskCompletionSource<HttpResponseMessage>();
            var second = new TaskCompletionSource<HttpResponseMessage>();
            using (var d = new PitVisitDelivery(dir,relay,()=>ms,()=>now,70))
            {
                Ready(d); Test("explicit_off_restart",d.Pending == 0);
                d.Enqueue(Key,Body()); d.Enqueue(Key,Body(Device)); d.Enqueue(Key,Body(Owner));
                calls = relay.Bodies.Count; relay.Reply = () => stuck.Task;
                Send(d); relay.Reply = () => second.Task; Send(d);
                relay.Respond(200,Ack(Owner)); Send(d); Send(d);
                Test("two_stuck_progress",relay.Bodies.Count == calls+3 && d.Pending == 2);
            }
            using (var d = Open())
            {
                relay.Respond(200,Ack()); Send(d);
                Test("no_relaunch_on_reopen",relay.Bodies.Count == calls+3 && d.Pending == 2);
                stuck.SetResult(new HttpResponseMessage(HttpStatusCode.Forbidden) { Content = new StringContent("{\"error\":\"policy_denied\"}") });
                Test("late_drain_retry",SpinWait.SpinUntil(() => { Send(d); return d.Pending == 1; },2000) && d.PolicyVersion == 1);
                second.SetResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Ack(Device)) });
                relay.Respond(200,Ack(Device));
                Test("late_drain_final",SpinWait.SpinUntil(() => { Send(d); return d.Pending == 0; },2000) && relay.Bodies.Count == calls+5);
            }
            // Fill the process-wide budget even across purge and reopen. A freed
            // slot must resume delivery; abandoned replies cannot claim a receipt.
            var never = new TaskCompletionSource<HttpResponseMessage>();
            calls = relay.Bodies.Count; relay.Reply = () => never.Task;
            using (var d = new PitVisitDelivery(dir,relay,()=>ms,()=>now,20))
            {
                Ready(d);
                for (int i=0; i<64; i++) d.Enqueue(Key,Body(Guid.NewGuid().ToString("D")));
                for (int i=0; i<66; i++) Send(d);
                Test("drain_budget",relay.Bodies.Count == calls+64 && d.Pending == 64);
                d.PurgeRevoked();
            }
            using (var d = Open())
            {
                Ready(d); d.Enqueue(Key,Body()); relay.Respond(200,Ack()); Send(d);
                Test("bounded_across_restart",relay.Bodies.Count == calls+64 && d.Pending == 1);
                never.SetCanceled();
                Test("budget_recovers",SpinWait.SpinUntil(() => { Send(d); return d.Pending == 0; },2000) && relay.Bodies.Count == calls+65);
            }
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir,true); }
        return passed;
    }
}
