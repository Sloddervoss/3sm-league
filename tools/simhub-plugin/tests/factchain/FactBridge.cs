using System;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;
using Fact = ThreeSM.EnduranceConnector.PitFactWire;

// Only the transport is replaced. Never log the private pipe protocol.
internal sealed class FactBridge : HttpMessageHandler
{
    int calls;
    static void Check(bool ok, string step) { if (!ok) throw new InvalidOperationException(step); }
    static JsonElement Read() => JsonSerializer.Deserialize<JsonElement>(Console.ReadLine() ?? throw new EndOfStreamException());
    static void Send(object message) => Console.WriteLine(JsonSerializer.Serialize(message));

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
    {
        calls++;
        Send(new { url = req.RequestUri.AbsoluteUri, method = req.Method.Method,
            authorization = req.Headers.Authorization.ToString(), type = req.Content.Headers.ContentType.ToString(),
            encoding = req.Content.Headers.ContentEncoding.ToString(), body = await req.Content.ReadAsByteArrayAsync(ct) });
        var reply = Read();
        return new HttpResponseMessage((HttpStatusCode)reply.GetProperty("status").GetInt32()) {
            Content = new ByteArrayContent(reply.GetProperty("body").GetBytesFromBase64())
        };
    }

    static void Main(string[] args)
    {
        string dir = args[0];
        bool restart = args[1] == "retry";
        var input = Read();
        string key = input.GetProperty("key").GetString(), token = input.GetProperty("token").GetString();
        string grant = input.GetProperty("grant").GetRawText();
        long ms = 0;
        using var relay = new FactBridge();
        using var visits = new PitVisitDelivery(dir, relay, () => ms, () => DateTime.UtcNow);
        using var facts = PitVisitDelivery.OpenFacts(dir, relay, () => ms, () => DateTime.UtcNow);
        void Pump(PitVisitDelivery d, int posts, int pending, string file)
        {
            int before = relay.calls;
            d.Pump();
            Check(d.Work.Wait(12000) && relay.calls == before + posts, "unexpected delivery count");
            Check(d.Pending == pending && File.Exists(Path.Combine(dir, file)) == (pending != 0), "journal after POST: " + file);
        }
        void FactPost(int pending, int posts = 1) => Pump(facts, posts, pending, "pit-facts-v1.bin");
        void Ready(PitVisitDelivery d) => d.ObserveResponse(key, grant, d.GrantGeneration, "0.8.0.0");
        foreach (var d in new[] { visits, facts })
            d.UpdateAuthority(key, true, "https://relay.invalid/functions/v1/simhub-ingest-v3", token);
        int cold = restart ? 2 : 0;
        FactPost(cold, 0);
        facts.ObserveResponse(key, input.GetProperty("legacy").GetRawText(), facts.GrantGeneration);
        Check(facts.PolicyVersion == 0, "F2 alone cannot authorize facts");
        FactPost(cold, 0);
        Ready(visits); Ready(facts);
        Check(facts.PolicyVersion == 1 && visits.PolicyVersion == 1 && visits.PolicyUpdatedAt == facts.PolicyUpdatedAt, "joint grant");
        var stop = new Fact.Stop(2, 7, 1, 0, null);
        if (!restart)
        {
            long generation = facts.GrantGeneration;
            var entry = DateTime.UtcNow.AddMinutes(-2);
            string parent = null;
            PitVisitLearnerTests.Replay(deliver: json => {
                Check(parent == null && visits.Enqueue(key, json), "single parent");
                parent = json;
            }, entryUtc: entry, policyTime: visits.PolicyUpdatedAt, binding: key);
            // Synthetic gate brackets straddle the replay's 591..641 s visit.
            string At(int offset) => entry.AddMilliseconds(offset).ToString("yyyy-MM-ddTHH:mm:ss.ffffffZ", CultureInfo.InvariantCulture);
            var gate = new Fact.Gate(.90m, .07m,
                new(new(At(-1100), 589.9m, .899m), new(At(-900), 590.1m, .901m)),
                new(new(At(50900), 641.9m, .069m), new(At(51100), 642.1m, .071m)), 52, 12, 3);
            byte[] Bytes(Fact.Payload dto) => Encoding.UTF8.GetBytes(Fact.Encode(parent, dto,
                key + " https://relay.invalid", token, DateTime.UtcNow).Json);
            Send(new { visit = Encoding.UTF8.GetBytes(parent), stop = Bytes(stop), gate = Bytes(gate) });
            Check(facts.EnqueueFact(key, generation, parent, stop), "stop admission");
            FactPost(1); // 503 parent_pending
            FactPost(1, 0); // backoff
            Pump(visits, 1, 0, "pit-visits-v1.bin");
            Check(facts.Pending == 1 && facts.EnqueueFact(key, generation, parent, gate), "late gate after parent ACK");
            FactPost(2); // killed after gate commit, before receipt
            throw new InvalidOperationException("expected process loss");
        }
        Check(visits.Pending == 0, "parent resurrected");
        void Retry(int pending)
        {
            ms += 300000; // beyond maximum jitter; renew at this monotonic instant
            Ready(facts);
            FactPost(pending);
        }
        Retry(2); // stop gets lost gate ACK
        Retry(2); // gate gets stop ACK
        Retry(1); // correct stop duplicate
        Retry(1); // replay that same ACK against remaining gate
        Retry(0); // correct gate duplicate
        string original = input.GetProperty("parent").GetString();
        long ticket = facts.GrantGeneration;
        Check(facts.EnqueueFact(key, ticket, original, stop) && facts.Pending == 1, "reoffer before withdrawal");
        FactPost(0); // SQL denial must also revoke the grant
        Check(facts.PolicyVersion == 0 && !facts.EnqueueFact(key, ticket, original, stop), "denial did not revoke");
    }
}
