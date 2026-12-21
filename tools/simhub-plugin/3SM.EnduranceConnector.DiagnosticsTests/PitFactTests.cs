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
using Fact = ThreeSM.EnduranceConnector.PitFactWire;

internal static class PitFactTests
{
    const string Device = "18a9a9ee-1b7c-4c7f-8d21-e97800cb72c2", Owner = "18a9a9ee-1b7c-4c7f-8d21-e97800cb72c3";
    const string Key = Device + "/" + Owner + "/1", Url = "https://relay.invalid:8443/functions/v1/simhub-ingest-v3";
    const string Epoch = "2026-10-30T00:00:00.123456Z", Uid = "8c90b6c5-adfc-4a26-9f12-7769add1f76c";
    const string Parent = """
        {"carId":"car-gt3","connectorVersion":"0.8.0.0","currentDriverId":"test","entry":{"capturedAt":"2026-10-31T09:14:10.123456Z","lapDistancePct":0.905,"onPitRoad":true,"sessionTimeSeconds":591},"exit":{"capturedAt":"2026-10-31T09:15:00.123456Z","lapDistancePct":0.065,"onPitRoad":false,"sessionTimeSeconds":641},"isInCar":true,"isStartSequence":false,"jumped":false,"laneSeconds":50,"observedSessionId":"sim-sub12345-s2","playerCarIdx":0,"policyUpdatedAt":"2026-10-30T00:00:00.123456Z","policyVersion":1,"revision":1,"segmentId":"seg-0123456789ab","sessionState":"racing","sessionType":"Race","skipped":null,"standingSeconds":10,"stretchSeconds":16,"trackConfig":"Full Course","trackId":42,"transportSessionId":"simhub-0123456789abcdef0123456789abcdef","visitUid":"8c90b6c5-adfc-4a26-9f12-7769add1f76c"}
        """;
    static readonly string Token = Guid.NewGuid().ToString("N");
    static readonly string Grant = JsonSerializer.Serialize(new { accepted = true, observation = new {
        enabled = true, available = true, mode = "on", policy = new { captureAllowed = true, policyVersion = 1 },
        identity = new { deviceId = Device, ownerUserId = Owner }, pitVisitsV1 = new { policyUpdatedAt = Epoch },
        pitFactsV1 = new { policyUpdatedAt = Epoch } } });
    static string Ack(string kind) => JsonSerializer.Serialize(new { stored = true, visitUid = Uid, revision = 1, kind, result = "duplicate" });
    static Fact.Stop Stop() => new(2, 7, 1, 0, null);
    static Fact.Gate Gate() => new(.90m,.07m,
        new(new("2026-10-31T09:14:09.023456Z",589.9m,.899m),new("2026-10-31T09:14:09.223456Z",590.1m,.901m)),
        new(new("2026-10-31T09:15:01.023456Z",641.9m,.069m),new("2026-10-31T09:15:01.223456Z",642.1m,.071m)),52,12,3);
    // Let the last queued worker run first, without timing or thread-pool assumptions.
    sealed class ReverseQueue : TaskScheduler
    {
        readonly Stack<Task> tasks = new();
        protected override IEnumerable<Task> GetScheduledTasks() => tasks.ToArray();
        protected override void QueueTask(Task task) => tasks.Push(task);
        protected override bool TryExecuteTaskInline(Task task, bool queued) => false;
        internal void RunAll() { while (tasks.TryPop(out var task)) TryExecuteTask(task); }
    }
    sealed class Relay : HttpMessageHandler
    {
        internal string Route = "pit-facts-v1";
        internal readonly List<string> Bodies = new();
        internal bool Correct = true;
        internal CancellationToken LastToken;
        internal Func<Task<HttpResponseMessage>> Reply = () => throw new IOException();
        internal void Respond(int status, string json) => Reply = () => Task.FromResult(new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(json) });
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
        {
            Correct &= req.Method == HttpMethod.Post && req.RequestUri.AbsoluteUri == Url.Replace("ingest-v3", Route)
                && req.Headers.Authorization.ToString() == "Bearer " + Token && req.Content.Headers.ContentType.MediaType == "application/json";
            Bodies.Add(await req.Content.ReadAsStringAsync());
            LastToken = ct;
            return await Reply().ConfigureAwait(false);
        }
    }
    public static int Run(Action<string,bool,string> check)
    {
        int passed = 0;
        void Test(string name, bool ok) { check("fact_" + name, ok, name); if (ok) passed++; }
        string dir = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"));
        long ms = 0;
        var now = new DateTime(2026,10,31,10,0,0,DateTimeKind.Utc);
        var relay = new Relay();
        PitVisitDelivery Open() => PitVisitDelivery.OpenFacts(dir, relay, () => ms, () => now);
        void Ready(PitVisitDelivery d) { d.UpdateAuthority(Key,true,Url,Token); d.ObserveResponse(Key,Grant,d.GrantGeneration); }
        void Send(PitVisitDelivery d) { ms += 300000; Ready(d); d.Pump(); if (!d.Work.Wait(3000)) throw new TimeoutException(); }
        bool Add(PitVisitDelivery d, Fact.Payload dto) => d.EnqueueFact(Key,d.GrantGeneration,Parent,dto);
        try
        {
            using var parent = new PitVisitDelivery(dir,relay,()=>ms,()=>now);
            Ready(parent);
            Test("parent",parent.Enqueue(Key,Parent));
            var sample = Gate();
            var encoded = Fact.Encode(Parent,sample,Key,Token,now);
            var startBytes = GC.GetAllocatedBytesForCurrentThread();
            var again = Fact.Encode(Parent,sample,Key,Token,now);
            var allocated = GC.GetAllocatedBytesForCurrentThread() - startBytes;
            Test("encode_gate_bytes_" + allocated, allocated < 72000 && encoded.Json == again.Json
                && Fact.Parse(again.Json,Key,Token,now).Json == encoded.Json);
            // The visit and both facts receive the same immutable parent bytes.
            // Never reuse mutable delivery state or the previous secret decision.
            var frozen = new string(Parent.ToCharArray());
            var row = PitVisitDeliveryWire.Parse(frozen, Key, Token);
            row.Uid = "changed"; row.Epoch = null; row.Version = 2; row.Blocked = true;
            startBytes = GC.GetAllocatedBytesForCurrentThread();
            var reused = Fact.Encode(frozen, sample, "other", Token, now);
            allocated = GC.GetAllocatedBytesForCurrentThread() - startBytes;
            Test("admitted_parent_bytes_" + allocated, allocated < 39500 && reused.Json == encoded.Json
                && reused.Scope == "other" && !reused.Blocked && reused.Uid == Uid + "/gate");
            var hidden = Parent.Replace("car-gt3", "car-\\u0067t3");
            PitVisitDeliveryWire.Parse(hidden, Key, Token);
            bool Reject(string json, string secret, DateTime at)
            {
                try { Fact.Encode(json, sample, Key, secret, at); return false; }
                catch (Exception ex) when (ex is FormatException || ex is ArgumentException) { return true; }
            }
            Test("new_secret", Reject(hidden, "car-gt3", now) && Reject(frozen, "Full Course", now));
            Test("new_time", Reject(frozen, Token, now.AddHours(-1)));
            Test("same_uid_bad_parent", Reject(frozen.Replace("\"revision\":1", "\"revision\":1,\"revision\":1"), Token, now)
                && Reject(frozen.Replace("\"laneSeconds\":50", "\"laneSeconds\":49"), Token, now));
            var escaped = Parent.Replace("sim-sub12345-s2", "sim-s\\u0075b12345-\\u00732")
                .Replace(":591}", ":591.0}").Replace(":641}", ":641.0}");
            Test("encode_escapes", Fact.Encode(escaped,sample,Key,Token,now).Json == encoded.Json);
            bool rejected = false;
            try { Fact.Encode(escaped,sample,Key,"sim-sub12345-s2",now); }
            catch (FormatException) { rejected = true; }
            Test("encode_projected_secret", rejected);
            using (var d = Open())
            {
                d.UpdateAuthority(Key,true,Url,Token);
                foreach (var bad in new [] { Grant.Replace("pitFactsV1","absent"), Grant.Replace("pitVisitsV1","absent"), Grant.Replace(Device,Owner), Grant.Replace("\"pitFactsV1\":{","\"pitFactsV1\":{\"extra\":true,"), Grant.Replace("\"pitFactsV1\":{\"policyUpdatedAt\":\"2026", "\"pitFactsV1\":{\"policyUpdatedAt\":\"2025") })
                { d.ObserveResponse(Key,bad,d.GrantGeneration); Test("reject_grant",d.PolicyVersion==0 && !Add(d,Stop())); }
                Ready(d); long old = d.GrantGeneration;
                ms+=60000; Test("expired",!Add(d,Stop())); Ready(d);
                Test("stale_capture",!d.EnqueueFact(Key,old,Parent,Stop()));
                Test("no_raw",!d.Enqueue(Key,Parent) && !parent.EnqueueFact(Key,parent.GrantGeneration,Parent,Stop()));
                Test("stop_validation",!Add(d,new Fact.Stop(2,7,0,null,null)) && !Add(d,new Fact.Stop(2,7,1,250.001m,null)) && !Add(d,new Fact.Stop(2,7,1,null,.0001m)));
                void Bad(string name,Action<Fact.Gate> mutate) { var g=Gate(); mutate(g); Test(name,!Add(d,g)); }
                Bad("grid",g=>g.aPct=.901m); Bad("reverse",g=>g.a.lo.lapDistancePct=.902m);
                Bad("wide",g=>g.b.hi.sessionTimeSeconds+=.051m); Bad("distance",g=>g.b.hi.lapDistancePct=.10m);
                Bad("utc",g=>g.a.lo.capturedAt=g.a.hi.capturedAt); Bad("span",g=>g.pitSegmentSeconds+=.004m);
                Bad("count",g=>g.referenceCount=2); Bad("median",g=>g.normalSegmentSeconds=null);
                Bad("quality",g=>g.quality="verified"); Bad("epoch",g=>g.a.lo.capturedAt=Epoch);
                Bad("precision",g=>g.a.lo.sessionTimeSeconds+=.0000000001m);
                Bad("lo_exclusive",g=>g.a.lo.lapDistancePct=g.aPct);
                Bad("utc_parent",g=> { g.b.lo.capturedAt="2026-10-31T09:14:59.023456Z"; g.b.hi.capturedAt="2026-10-31T09:14:59.223456Z"; });
                Test("parent_sim",!d.EnqueueFact(Key,d.GrantGeneration,Parent.Replace(":591",":590").Replace(":641",":640"),Gate()));
                Test("two",Add(d,Stop()) && Add(d,Gate()) && Add(d,Stop()) && !Add(d,new Fact.Stop(1,8,1,null,null)) && d.Pending==2);
                Send(d); Test("lost",d.Pending==2 && relay.Bodies.Count==1);
            }
            using (var d = Open())
            {
                d.UpdateAuthority(Key,true,Url,Token); d.Pump(); d.Work.Wait(); Test("restart",d.Pending==2 && relay.Bodies.Count==1);
                relay.Respond(503,"{\"error\":\"parent_pending\"}"); Send(d);
                relay.Respond(200,Ack("stop")); Send(d);
                Test("cross",d.Pending==2 && relay.Bodies[1]==relay.Bodies[0] && relay.Bodies[2]!=relay.Bodies[0]);
                relay.Respond(200,Ack("gate")); Send(d); Test("reverse_cross",d.Pending==2);
                relay.Respond(202,Ack("gate")); Send(d); Test("202",d.Pending==2);
                relay.Respond(200,Ack("stop")); Send(d); Test("duplicate",d.Pending==1 && relay.Bodies.Last()==relay.Bodies[0]);
            }
            using (var d = Open())
            {
                string ack=Ack("gate");
                foreach (var bad in new[]{ack.Replace("\"kind\":\"gate\",",""),ack.Replace(Uid,Device),ack.Replace("true","1"),ack.Replace(":1,",":1.00000000000000001,"),ack.Replace("{","{\"stored\":true,"),ack.Replace("{","{\"x\":1,"),ack+"!",ack.Replace("duplicate","updated")})
                { relay.Respond(200,bad); Send(d); Test("strict",d.Pending==1 && relay.Bodies.Last()==relay.Bodies[2]); }
                relay.Respond(200,ack.Replace("duplicate","inserted")); Send(d);
                Test("inserted",relay.Correct && d.Pending==0 && parent.Pending==1);
                using var stopJson=JsonDocument.Parse(relay.Bodies[0]);
                var stop=stopJson.RootElement.GetProperty("facts");
                Test("null_zero",stop.GetProperty("fuelBeforeLitres").GetDecimal()==0 && stop.GetProperty("fuelAfterLitres").ValueKind==JsonValueKind.Null);
                Test("private",relay.Bodies.All(b=> !b.Contains(Token) && !b.Contains(Device) && !b.Contains(Owner) && !b.Contains("currentDriver") && !b.Contains("carId")));
                foreach (var pair in new[]{("parent",Parent),("stop",relay.Bodies[0]),("gate",relay.Bodies[2])})
                    File.WriteAllText(Path.Combine(AppContext.BaseDirectory,"pit-fact-"+pair.Item1+".json"),pair.Item2);
                Test("reseed",Add(d,Stop()) && Add(d,Gate()));
                relay.Respond(409,"{}"); Send(d); Test("isolated",d.Pending==1);
                long old=d.GrantGeneration;
                relay.Respond(403,"{\"error\":\"policy_denied\"}"); Send(d);
                d.ObserveResponse(Key,Grant,old); Test("denial",d.Pending==0 && d.PolicyVersion==0);
                Ready(d); Test("enqueue",Add(d,Stop()));
                var late=new TaskCompletionSource<HttpResponseMessage>();
                using var started=new ManualResetEventSlim();
                relay.Reply=()=> { started.Set(); return late.Task; };
                long stale=d.GrantGeneration; d.Pump(); Test("started",started.Wait(3000));
                d.UpdateAuthority(Key,false,Url,Token); Test("optout",d.Pending==0 && !Add(d,Stop()) && SpinWait.SpinUntil(()=>relay.LastToken.IsCancellationRequested,3000));
                d.UpdateAuthority(Key,true,Url,Token); d.ObserveResponse(Key,Grant,stale);
                Test("late_grant",d.PolicyVersion==0);
                Ready(d); Test("again",Add(d,Stop()));
                late.SetResult(new HttpResponseMessage(HttpStatusCode.OK) { Content=new StringContent(Ack("stop")) });
                Test("late_ack",d.Work.Wait(3000) && d.Pending==1);
            }
            using (var d=Open())
            {
                d.UpdateAuthority(Key+"0",true,Url,Token); Test("binding",d.Pending==0);
                Ready(d); Test("seed",Add(d,Gate()));
                using var second=Open(); Test("marker",second.PurgeRevoked() && !Add(d,Gate()) && d.Pending==0);
                Ready(d);
                var wrap=Gate(); wrap.aPct=0; wrap.a.lo.lapDistancePct=.999m; wrap.a.hi.lapDistancePct=.001m;
                wrap.referenceCount=2; wrap.normalSegmentSeconds=null;
                Test("wrap_no_reference",Add(d,wrap));
                d.ObserveResponse(Key,Grant.Replace(Epoch,Epoch.Replace("123456","123457")),d.GrantGeneration);
                Test("changed_epoch",d.Pending==0 && !Add(d,Stop())); Ready(d);
                Test("old_origin",Add(d,Stop())); d.UpdateAuthority(Key,true,Url.Replace("8443","8444"),Token);
                Test("new_origin",d.Pending==0); Ready(d);
                Test("grant_seed",Add(d,Stop()));
                foreach (int status in new[]{401,404,426})
                {
                    relay.Respond(status,"{}"); Send(d); int count=relay.Bodies.Count;
                    ms+=300000; d.Pump(); d.Work.Wait(); Test("regrant_"+status,d.PolicyVersion==0 && d.Pending==1 && relay.Bodies.Count==count);
                }
                d.ObserveResponse(Key,Grant.Replace("captureAllowed\":true","captureAllowed\":false"),d.GrantGeneration);
                Test("policy_off",d.Pending==0 && d.PolicyVersion==0); Ready(d);
                for(int i=0;i<64;i++) if(!d.EnqueueFact(Key,d.GrantGeneration,Parent.Replace(Uid,Guid.NewGuid().ToString()),Stop())) throw new Exception("capacity");
                Test("cap",d.Pending==64 && !Add(d,Stop()) && parent.Pending==1);
                now=now.AddDays(1); Ready(d); Test("age",d.Pending==0);
            }
            now=now.AddDays(-1);
            int host=Environment.CurrentManagedThreadId;
            using (var d=PitVisitDelivery.OpenFacts(dir,relay,()=>Environment.CurrentManagedThreadId==host ? ms : ms+60000,()=>now))
            {
                Ready(d); Test("stale_seed",Add(d,Stop())); int count=relay.Bodies.Count;
                d.Pump(); d.Work.Wait(); Test("stale_http",d.Pending==1 && relay.Bodies.Count==count);
            }
            using (var d=PitVisitDelivery.OpenFacts(dir,relay,()=>ms,()=>now,100))
            {
                Ready(d); Test("timeout_seed",Add(d,Gate()));
                var hung=new TaskCompletionSource<HttpResponseMessage>(); relay.Reply=()=>hung.Task;
                int count=relay.Bodies.Count; d.Pump(); Test("timeout",d.Work.Wait(3000) && d.Pending==2 && relay.Bodies.Count==count+1);
                relay.Respond(200,Ack("gate")); Send(d); Test("other_kind",d.Pending==1 && relay.Bodies.Last()==relay.Bodies[2]);
                hung.SetResult(new HttpResponseMessage(HttpStatusCode.OK) { Content=new StringContent(Ack("stop")) });
            }
        }
        finally { if(Directory.Exists(dir)) Directory.Delete(dir,true); }
        try
        {
            using var visits = new PitVisitDelivery(dir,relay,()=>ms,()=>now);
            using var linked = visits.OpenSupplements(dir,relay,()=>ms,()=>now);
            var sample = new PitVisitSupplement(Parent, new PitVisitEvidence { VisitUid=Uid, WaitingSeconds=2,
                StallStandingSeconds=7, UnknownStandingSeconds=1, FuelBeforeLitres=20.1235 });
            var since = PitVisitDeliveryWire.Stamp(Epoch);
            var stop = (Fact.Stop)Fact.FromSupplement(sample,since,590,"0.8.0.0");
            Test("projection",stop.fuelBeforeLitres==20.124m && stop.fuelAfterLitres==null);
            Test("late_utc",Fact.FromSupplement(sample,now,590,"0.8.0.0")==null);
            Test("late_sim",Fact.FromSupplement(sample,since,591,"0.8.0.0")==null);
            Test("different_version",Fact.FromSupplement(sample,since,590,"0.8.0.1")==null);
            visits.UpdateAuthority(Key,true,Url,Token);
            linked.UpdateAuthority(Key,true,Url,Token);
            void Reply(string body) => visits.ObservePair(Key,body,visits.GrantGeneration,linked,linked.GrantGeneration,"0.8.0.0");
            Reply(Grant);
            Test("joint",Add(linked,stop));
            var old = linked.GrantGeneration;
            Reply(Grant.Replace("pitFactsV1","absent"));
            Test("old_server",visits.PolicyVersion==1 && visits.Enqueue(Key,Parent) && linked.PolicyVersion==0);
            visits.ObservePair(Key,Grant,visits.GrantGeneration,linked,old,"0.8.0.0");
            Test("stale_reply",linked.PolicyVersion==0);
            Reply(Grant);
            Test("joint_renew",!linked.EnqueueFact(Key,old,Parent,Gate()) && Add(linked,Gate()));
            int sent=relay.Bodies.Count;
            visits.ObserveResponse(Key,null);
            linked.Pump(); linked.Work.Wait();
            Test("parent_withdrawn",linked.PolicyVersion==0 && relay.Bodies.Count==sent);
            Reply(Grant);
            relay.Respond(403,"{\"error\":\"policy_denied\"}");
            visits.Pump(); visits.Work.Wait();
            Test("parent_denied",visits.Pending==0 && linked.Pending==0 && relay.Bodies.Count==sent+1);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir,true); }
        foreach (var mode in new[] { "held", "withdraw", "optout", "lost_fact" })
        try
        {
            var queue = new ReverseQueue();
            var response = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
            var host = new Relay { Route = "pit-visits-v1", Reply = () => response.Task };
            var facts = new Relay();
            using var visits = new PitVisitDelivery(dir,host,()=>ms,()=>now);
            using var linked = visits.OpenSupplements(dir,facts,()=>ms,()=>now);
            visits.UpdateAuthority(Key,true,Url,Token);
            linked.UpdateAuthority(Key,true,Url,Token);
            void GrantPair(string json) => visits.ObservePair(Key,json,visits.GrantGeneration,linked,linked.GrantGeneration,"0.8.0.0");
            GrantPair(Grant);
            Test("queued_"+mode,visits.Enqueue(Key,Parent) && Add(linked,Stop()) && Add(linked,Gate()));
            bool parentStarted = false;
            facts.Reply = () => {
                parentStarted = host.Correct && facts.Correct && host.Bodies.SequenceEqual(new[] { Parent });
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Ack("stop")) });
            };
            visits.Pump(queue); linked.Pump(queue);
            if (mode == "withdraw") { visits.ObserveResponse(Key,null); GrantPair(Grant); }
            if (mode == "lost_fact") { GrantPair(Grant.Replace("pitFactsV1","absent")); GrantPair(Grant); }
            if (mode == "optout") { visits.PurgeRevoked(); linked.PurgeRevoked(); }
            queue.RunAll();
            if (mode == "held")
            {
                Test("parent_first",linked.Work.Wait(2000) && parentStarted && !visits.Work.IsCompleted && linked.Pending==1);
                facts.Respond(200,Ack("gate"));
                visits.Pump(queue); linked.Pump(queue); queue.RunAll();
                Test("gate_before_parent_result",linked.Work.Wait(2000) && linked.Pending==0 && !visits.Work.IsCompleted && host.Bodies.Count==1);
            }
            else Test("fenced_"+mode,linked.Work.Wait(2000) && facts.Bodies.Count==0 && host.Bodies.Count==(mode=="lost_fact"?1:0));
            response.SetResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
            Test("released_"+mode,visits.Work.Wait(2000) && visits.Pending==(mode=="optout"?0:1));
            if (mode == "lost_fact")
            {
                // A fresh ticket can progress immediately even while F2 backs off.
                visits.Pump(queue); linked.Pump(queue); queue.RunAll();
                Test("during_parent_backoff",linked.Work.Wait(2000) && parentStarted && linked.Pending==1 && host.Bodies.Count==1);
            }
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir,true); }
        return passed;
    }
}
