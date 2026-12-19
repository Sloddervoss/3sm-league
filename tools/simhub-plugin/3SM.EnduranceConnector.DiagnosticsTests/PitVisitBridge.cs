using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;

// Private stdin/stdout pipes only. Never print the protocol to a test log.
internal sealed class PitVisitBridge : HttpMessageHandler
{
    int calls;
    static JsonElement Receive() => JsonSerializer.Deserialize<JsonElement>(Console.ReadLine() ?? throw new EndOfStreamException());
    static void Check(bool ok, string step) { if (!ok) throw new InvalidOperationException(step); }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken ct)
    {
        calls++;
        Console.WriteLine(JsonSerializer.Serialize(new {
            url = req.RequestUri.AbsoluteUri, method = req.Method.Method,
            authorization = req.Headers.Authorization.ToString(), type = req.Content.Headers.ContentType.ToString(),
            encoding = req.Content.Headers.ContentEncoding.ToString(), body = await req.Content.ReadAsByteArrayAsync(ct)
        }));
        var response = Receive();
        return new HttpResponseMessage((HttpStatusCode)response.GetProperty("status").GetInt32()) {
            Content = new ByteArrayContent(response.GetProperty("body").GetBytesFromBase64())
        };
    }

    internal static int Run(string dir, string phase)
    {
        var input = Receive();
        string key = input.GetProperty("key").GetString();
        using var relay = new PitVisitBridge();
        string journal = Path.Combine(dir, "pit-visits-v1.bin");
        using var d = new PitVisitDelivery(dir, relay, () => Environment.TickCount64, () => DateTime.UtcNow);
        d.UpdateAuthority(key, true, "https://relay.invalid/functions/v1/simhub-ingest-v3", input.GetProperty("token").GetString());
        d.Pump();
        Check(d.Work.Wait(3000) && relay.calls == 0 && d.Pending == (phase == "retry" ? 1 : 0), "cold journal / no capability");
        d.ObserveResponse(key, input.GetProperty("grant").GetRawText());
        Check(d.PolicyVersion == 1, "fresh grant");
        if (phase != "retry")
        {
            int captures = 0;
            var frame = PitVisitLearnerTests.Replay(deliver: json => {
                captures++;
                Console.WriteLine(JsonSerializer.Serialize(new { capture = Encoding.UTF8.GetBytes(json) }));
                Check(d.Enqueue(key, json), "enqueue");
            }, entryUtc: DateTime.UtcNow.AddMinutes(-2), policyTime: d.PolicyUpdatedAt, binding: key);
            Check(captures == 1 && frame.PitVisits == null, "one dedicated capture");
        }
        Check(d.Pending == 1 && File.Exists(journal), "pending before POST");
        d.Pump();
        Check(d.Work.Wait(12000) && relay.calls == 1 && d.Pending == 0, "ACK / denial");
        Check(d.PolicyVersion == (phase == "deny" ? 0 : 1), "authorization after response");
        Check(!File.Exists(journal), "journal not cleared");
        return 0;
    }
}
