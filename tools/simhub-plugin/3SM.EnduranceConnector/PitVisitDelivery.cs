using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using Wire = ThreeSM.EnduranceConnector.PitVisitDeliveryWire;
using Visit = ThreeSM.EnduranceConnector.PitVisitDeliveryWire.Visit;

namespace ThreeSM.EnduranceConnector
{
    // One writer, one outstanding request. No authority (or negotiated readiness)
    // survives disposal. Only the original, closed visits and their scopes do.
    internal sealed class PitVisitDelivery : IDisposable
    {
        private const int Capacity = 64, MaxFile = 384 * 1024;
        private readonly object gate = new object();
        private readonly List<Visit> rows = new List<Visit>();
        private readonly Func<long> millis;
        private readonly Func<DateTime> utc;
        private readonly HttpClient client;
        private readonly Random jitter = new Random();
        private readonly string file;
        private FileStream lease;
        private bool disposed, fault;
        private Uri endpoint;
        private string binding, scope, token, epoch;
        private int version;
        private long observed, fence, nextSweep;
        private CancellationTokenSource active;
        private Task work = Task.CompletedTask;
        private readonly Dictionary<string, Task> draining = new Dictionary<string, Task>();
        private readonly int deadlineMs;
        private bool established;
        internal Task Work { get { lock (gate) return work; } }
        internal int Pending { get { lock (gate) return rows.Count(v => !v.Blocked); } }
        internal string PolicyUpdatedAt { get { lock (gate) return Ready() ? epoch : null; } }
        internal int PolicyVersion { get { lock (gate) return Ready() ? version : 0; } }

        internal PitVisitDelivery(string directory) : this(directory, null, Clock(), () => DateTime.UtcNow) { }
        private static Func<long> Clock()
        {
            var timer = Stopwatch.StartNew();
            return () => timer.ElapsedMilliseconds;
        }
        internal PitVisitDelivery(string directory, HttpMessageHandler handler, Func<long> milliseconds, Func<DateTime> utcNow, int deadline = 8000)
        {
            millis = milliseconds; utc = utcNow; deadlineMs = deadline;
            client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }, handler == null)
            {
                Timeout = TimeSpan.FromSeconds(8), MaxResponseContentBufferSize = 4096
            };
            try
            {
                if (string.IsNullOrWhiteSpace(directory) || !Path.IsPathRooted(directory)) throw new IOException();
                Directory.CreateDirectory(directory);
                file = Path.Combine(directory, "pit-visits-v1.bin");
                lease = new FileStream(file + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                File.Delete(file + ".tmp");
                if (lease.Length != 0) Purge();
                if (fault) return;
                Restore();
                Prune(v => false);
            }
            catch (Exception) { fault = true; rows.Clear(); }
        }

        private bool Ready()
        {
            if (disposed || version == 0 || binding == null) return false;
            long age = millis() - observed;
            return age >= 0 && age < 60000;
        }
        private void Revoke()
        {
            fence++; version = 0; epoch = null;
            if (active != null) active.CancelAfter(0);
        }
        private static Uri Target(string url)
        {
            Uri source;
            if (url == null || url.Length > 512 || !Uri.TryCreate(url, UriKind.Absolute, out source)
                || source.Scheme != Uri.UriSchemeHttps || source.UserInfo.Length != 0 || source.Host.Length == 0
                || source.AbsolutePath != "/functions/v1/simhub-ingest-v3" || source.Query.Length != 0 || source.Fragment.Length != 0
                || !source.IsWellFormedOriginalString()) return null;
            return new Uri(source, "/functions/v1/simhub-pit-visits-v1");
        }
        internal void UpdateAuthority(string bindingKey, bool allowed, string ingestUrl, string bearerToken)
        {
            var target = Target(ingestUrl);
            bool known = Wire.Binding(bindingKey);
            bool valid = allowed && known && target != null && bearerToken != null && bearerToken.Length >= 32 && bearerToken.Length <= 160
                && bearerToken.All(c => c > ' ' && c < 127);
            lock (gate)
            {
                if (disposed) return;
                if (valid && binding == bindingKey && target == endpoint && bearerToken == token) return;
                Revoke();
                binding = valid ? bindingKey : null;
                token = valid ? bearerToken : null;
                endpoint = valid ? target : null;
                scope = valid ? binding + " " + endpoint.GetLeftPart(UriPartial.Authority) : null;
                // Unknown at startup is not consent and cannot dispatch. An explicit
                // opt-out or loss of an established pairing retires old data.
                if (valid && rows.Exists(v => v.Scope != scope)) Purge();
                else if (!allowed && (known || established)) Purge();
                established = valid;
            }
        }
        internal void ObserveResponse(string bindingKey, string responseJson)
        {
            lock (gate)
            {
                if (disposed || binding == null || bindingKey != binding) return;
                string updated = null; int policy = 0; bool denied = false;
                try { policy = Wire.Capability(bindingKey, responseJson, out updated, out denied); }
                catch (Exception) { policy = 0; }
                if (!Ready() || policy == 0 || policy != version || updated != epoch) Revoke();
                if (denied) Purge();
                if (policy == 0) return;
                version = policy; epoch = updated; observed = millis();
                if (rows.Exists(v => !Matches(v))) Purge();
                else Prune(v => false);
            }
        }
        private bool Matches(Visit v) { return v.Scope == scope && v.Version == version && v.Epoch == epoch; }
        private bool Expired(Visit v)
        {
            var age = utc() - v.Entry;
            return age.TotalSeconds < -60 || age.TotalDays >= 1;
        }
        internal bool Enqueue(string bindingKey, string bodyJson)
        {
            lock (gate)
            {
                if (!Ready() || fault || binding != bindingKey) return false;
                Visit visit;
                try { visit = Wire.Parse(bodyJson, scope, token); }
                catch (Exception) { return false; }
                if (!Matches(visit) || Expired(visit)) return false;
                var prior = rows.Find(v => v.Uid == visit.Uid);
                if (prior != null) return !prior.Blocked && prior.Json == bodyJson;
                if (rows.Count >= Capacity) Prune(v => v.Blocked);
                if (fault || rows.Count >= Capacity || !Ready()) return false;
                rows.Add(visit);
                if (Save()) return true;
                rows.Remove(visit); return false;
            }
        }

        internal void Pump()
        {
            lock (gate)
            {
                if (disposed || fault || !work.IsCompleted || rows.Count == 0) return;
                var now = millis();
                foreach (var key in draining.Where(pair => pair.Value.IsCompleted).Select(pair => pair.Key).ToArray()) draining.Remove(key);
                var row = Ready() && draining.Count < 2
                    ? rows.Find(v => !v.Blocked && v.Due <= now && !draining.ContainsKey(v.Uid) && Matches(v)) : null;
                if (row == null && now < nextSweep) return;
                nextSweep = now + 60000;
                var ticket = fence;
                work = Task.Run(() => Deliver(row, ticket));
            }
        }
        private bool Current(Visit row, long ticket)
        {
            return !fault && ticket == fence && row != null && rows.Contains(row) && Matches(row) && !Expired(row) && Ready();
        }
        private async Task Deliver(Visit row, long ticket)
        {
            using (var request = new HttpRequestMessage(HttpMethod.Post, (Uri)null))
            using (var cancel = new CancellationTokenSource())
            {
                int status = 0; bool ack = false, denied = false;
                try
                {
                    Task<HttpResponseMessage> pending;
                    lock (gate)
                    {
                        if (disposed || fault || ticket != fence) return;
                        Prune(v => false);
                        if (!Current(row, ticket)) return;
                        request.RequestUri = endpoint;
                        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                        request.Content = new ByteArrayContent(Wire.Utf8.GetBytes(row.Json));
                        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
                        // Same critical section as revocation, including the actual
                        // handler launch. No scheduled continuation can reuse a grant.
                        if (!Current(row, ticket)) return;
                        active = cancel;
                        cancel.CancelAfter(deadlineMs);
                        pending = client.SendAsync(request, HttpCompletionOption.ResponseContentRead, cancel.Token);
                    }
                    // Some handlers ignore cancellation during body reads. Stop
                    // waiting without launching the same UID twice or allowing
                    // a late result to touch this journal (even after restart).
                    if (await Task.WhenAny(pending, Task.Delay(deadlineMs)).ConfigureAwait(false) != pending)
                    {
                        lock (gate) draining[row.Uid] = Drain(pending);
                        return;
                    }
                    using (var response = await pending.ConfigureAwait(false))
                    {
                        status = (int)response.StatusCode;
                        if (status == 200 || status == 403)
                        {
                            var data = await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                            if (status == 200) ack = data.Length <= 4096 && Wire.Ack(Wire.Utf8.GetString(data), row.Uid);
                            else denied = data.Length <= 4096 && Wire.PolicyDenied(Wire.Utf8.GetString(data));
                        }
                    }
                }
                catch (Exception) { /* Network, malformed or oversized reply: no evidence of commit. */ }
                finally
                {
                    lock (gate)
                    {
                        if (active == cancel) active = null;
                        if (Current(row, ticket))
                        {
                            if (cancel.IsCancellationRequested) Complete(row, 0, false);
                            else if (denied) { Revoke(); Purge(); }
                            else Complete(row, status, ack);
                        }
                    }
                }
            }
        }
        private static async Task Drain(Task<HttpResponseMessage> pending)
        {
            try { (await pending.ConfigureAwait(false)).Dispose(); }
            catch (Exception) { }
        }
        private void Complete(Visit row, int status, bool ack)
        {
            if (ack)
            {
                rows.Remove(row);
                if (!Save()) rows.Add(row);
                return;
            }
            switch (status)
            {
                case 400: case 409: case 413: case 415: case 422:
                    row.Blocked = true; Save(); return;
                case 401: case 403: case 404: case 405: case 426:
                    Revoke(); break;
            }
            row.Failures = Math.Min(7, row.Failures + 1);
            int delay = 1000 << row.Failures;
            row.Due = millis() + delay + jitter.Next(delay);
            rows.Remove(row); rows.Add(row);
        }

        // The shipping net48 assembly always uses authenticated Windows user
        // protection. Only the portable diagnostics harness uses a checksum.
        private static byte[] Protect(byte[] data, bool writing)
        {
#if NET8_0_OR_GREATER
            using (var hash = SHA256.Create())
            {
                if (writing) return hash.ComputeHash(data).Concat(data).ToArray();
                var plain = data.Skip(32).ToArray();
                if (!hash.ComputeHash(plain).SequenceEqual(data.Take(32))) throw new InvalidDataException();
                return plain;
            }
#else
            return writing ? ProtectedData.Protect(data, null, DataProtectionScope.CurrentUser)
                : ProtectedData.Unprotect(data, null, DataProtectionScope.CurrentUser);
#endif
        }
        private void Restore()
        {
            byte[] data;
            try
            {
                using (var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var reader = new BinaryReader(input))
                {
                    if (input.Length > MaxFile) throw new InvalidDataException();
                    data = reader.ReadBytes((int)input.Length);
                }
            }
            catch (FileNotFoundException) { return; }
            using (var reader = new BinaryReader(new MemoryStream(Protect(data, false)), Wire.Utf8))
            {
                int count = reader.ReadInt32();
                if (count < 0 || count > Capacity) throw new InvalidDataException();
                for (int i = 0; i < count; i++)
                {
                    var savedScope = reader.ReadString();
                    var visit = Wire.Parse(reader.ReadString(), savedScope, null);
                    visit.Blocked = reader.ReadBoolean();
                    if (rows.Any(r => r.Uid == visit.Uid)) throw new InvalidDataException();
                    rows.Add(visit);
                }
                if (reader.BaseStream.Position != reader.BaseStream.Length) throw new InvalidDataException();
            }
        }
        // A snapshot contains a single scope and policy. Mark revocations on
        // the independent lease first: a locked snapshot or interrupted unlink
        // must not bring an old grant back to life on the next startup.
        private void Purge()
        {
            if (lease == null || disposed) return;
            bool empty = rows.Count == 0;
            rows.Clear();
            try
            {
                if (empty && !fault && lease.Length == 0) return;
                lease.SetLength(1); lease.Flush(true);
                File.Delete(file);
                lease.SetLength(0); lease.Flush(true);
            }
            catch (Exception)
            {
                fault = true;
                try { File.Delete(file); } catch (Exception) { }
            }
        }
        private void Prune(Predicate<Visit> remove)
        {
            if (lease == null || disposed) return;
            if (rows.RemoveAll(v => Expired(v) || remove(v)) > 0) Save();
        }
        private bool Save()
        {
            try
            {
                if (rows.Count == 0) { File.Delete(file); return true; }
                byte[] data;
                using (var stream = new MemoryStream())
                using (var writer = new BinaryWriter(stream, Wire.Utf8))
                {
                    writer.Write(rows.Count);
                    foreach (var row in rows) { writer.Write(row.Scope); writer.Write(row.Json); writer.Write(row.Blocked); }
                    writer.Flush(); data = Protect(stream.ToArray(), true);
                }
                if (data.Length > MaxFile) throw new InvalidDataException();
                using (var output = new FileStream(file + ".tmp", FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    output.Write(data, 0, data.Length); output.Flush(true);
                }
                if (File.Exists(file)) File.Replace(file + ".tmp", file, null);
                else File.Move(file + ".tmp", file);
                return true;
            }
            catch (Exception)
            {
                fault = true;
                try { File.Delete(file + ".tmp"); } catch (Exception) { }
                return false;
            }
        }
        public void Dispose()
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true; Revoke(); binding = token = scope = null;
                if (lease != null) lease.Dispose();
            }
            client.Dispose();
        }
    }
}
