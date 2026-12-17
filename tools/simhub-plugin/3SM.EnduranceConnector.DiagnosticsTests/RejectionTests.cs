using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using ThreeSM.EnduranceConnector;

internal static class RejectionTests
{
    private sealed class Handler : HttpMessageHandler
    {
        public int Calls;
        public HttpStatusCode Status = HttpStatusCode.OK;
        public string Error = "not_bound";
        public Action DuringRequest;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
        {
            Calls++;
            DuringRequest?.Invoke();
            return Task.FromResult(new HttpResponseMessage(Status) {
                Content = new StringContent(Status == HttpStatusCode.OK ? "{\"contract\":\"3sm-overlay.v1\"}"
                    : "{\"error\":\"" + Error + "\"}")
            });
        }
    }

    public static int Run(Action<string, bool, string> check)
    {
        var clock = new MutableClock();
        var handler = new Handler();
        var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N") + ".json");
        try
        {
            using (var client = new OverlayClient(new Uri("https://example.invalid/"), path, handler, clock.Now))
            {
                client.SetToken("fixture");
                void Tick(int seconds, bool running = true)
                {
                    clock.Advance(seconds);
                    client.Tick(running, running);
                    var active = typeof(OverlayClient).GetField("_activeRequest", BindingFlags.NonPublic | BindingFlags.Instance);
                    if (!((Task)active.GetValue(client)).Wait(3000)) throw new TimeoutException();
                }
                Tick(0);
                check("OV1", client.Snapshot != null && File.Exists(path), "bound plan cached");
                handler.Status = HttpStatusCode.Conflict;
                handler.Error = "other";
                Tick(5);
                check("OV2", client.Snapshot != null && client.LastError == "other", "unrelated conflict");
                handler.Error = "not_bound";
                Tick(5);
                check("OV3", handler.Calls == 3 && client.Snapshot == null && client.PlanAgeSeconds == -1
                    && !File.Exists(path) && client.LastError == "not_bound", "unbind clears plan");
                Tick(29);
                check("OV4", handler.Calls == 3, "no fast poll");
                handler.Status = HttpStatusCode.OK;
                Tick(1);
                Tick(5);
                check("OV5", handler.Calls == 5 && client.Snapshot != null, "recovery and fast poll");
                handler.Status = HttpStatusCode.Conflict;
                Tick(5, false);
                Tick(30, false);
                check("OV6", handler.Calls == 6, "idle stays slow");
                client.SetToken("second");
                handler.DuringRequest = () => { client.Clear(); client.SetToken("third"); };
                Tick(0);
                check("OV7", handler.Calls == 7 && client.LastError == "", "old rejection ignored");
                handler.Status = HttpStatusCode.OK;
                Tick(0);
                check("OV8", handler.Calls == 8 && client.Snapshot == null && !File.Exists(path), "old success ignored");
                handler.DuringRequest = null;
                Tick(0);
                check("OV9", handler.Calls == 9 && client.Snapshot != null, "new pairing immediate");
            }
        }
        finally { File.Delete(path); }
        var gate = new IngestRejectionGate();
        check("IG1", !gate.Defer("A", 0), "first frame");
        gate.Record("A", 422, 0);
        gate.Record("A", 422, 500);
        check("IG2", !gate.Defer("A", 1000), "isolated failures do not throttle");
        gate.Record("A", 422, 1000);
        check("IG3", gate.Defer("A", 2999) && !gate.Defer("A", 3000), "short pause");
        gate.Record("A", 422, 3000);
        check("IG4", gate.Defer("A", 7999) && !gate.Defer("A", 8000), "bounded probe");
        gate.Record("A", 202, 8000);
        gate.Record("A", 422, 8500);
        check("IG5", !gate.Defer("A", 9000), "accepted frame resets streak");
        gate.Record("A", 422, 9000);
        gate.Record("A", 409, 9500);
        gate.Record("A", 422, 10000);
        check("IG6", !gate.Defer("A", 10500), "different status breaks streak");
        gate.Record("A", 422, 10500);
        gate.Record("A", 422, 11000);
        check("IG7", gate.Defer("A", 11500) && !gate.Defer("B", 11500), "new transport immediate");
        gate.Record("A", 422, 12000);
        check("IG8", !gate.Defer("B", 12500), "late response isolated");
        var plugin = File.ReadAllText(Path.Combine(AppContext.BaseDirectory,
            "../../../../3SM.EnduranceConnector/EnduranceConnectorPlugin.cs"));
        check("IG9", plugin.Contains("central && _rejections.Defer(_sessionId, now)")
            && plugin.Contains("_rejections.Record(envelope.TransportSessionId, result.HttpStatus,")
            && plugin.Contains("_rejections.Record(envelope.TransportSessionId, (int)response.StatusCode,"),
            "central scheduler, mixed and legacy clients wired");
        return 18;
    }
}
