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
    // One writer, one foreground request. No authority (or negotiated readiness)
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
        internal string JournalDirectory => Path.GetDirectoryName(file);
        private FileStream lease;
        private bool disposed, fault, retryPurge;
        private Uri endpoint;
        private string binding, scope, token, epoch;
        private int version;
        private long observed, fence, nextSweep;
        private CancellationTokenSource active;
        private Task work = Task.CompletedTask;
        private Task launch = Task.CompletedTask;
        // A handler may outlive Dispose and the journal lease. Reserve only the
        // UID (UID/kind for facts) across instances, never a journal, credential or grant. At most
        // one journal's worth of outstanding sends, even across repeated opens.
        private static readonly HashSet<string> visitsInFlight = new HashSet<string>(), factsInFlight = new HashSet<string>();
        private readonly HashSet<string> outstanding;
        private readonly bool facts;
        private readonly PitVisitDelivery parent;
        private PitVisitDelivery supplements;
        private Version grantedConnector;
        internal long GrantGeneration { get { lock (gate) return fence; } }
        internal long? ReadyGeneration { get { lock (gate) return Ready() ? (long?)fence : null; } }
        private readonly int deadlineMs;
        private bool established;
        internal Task Work { get { lock (gate) return work; } }
        internal int Pending { get { lock (gate) return rows.Count(v => !v.Blocked); } }
        internal string PolicyUpdatedAt { get { lock (gate) return Ready() ? epoch : null; } }
        internal int PolicyVersion { get { lock (gate) return Ready() ? version : 0; } }

        internal PitVisitDelivery(string directory) : this(directory, null, Clock(), () => DateTime.UtcNow) { }
        internal static PitVisitDelivery OpenFacts(string directory, HttpMessageHandler handler = null,
            Func<long> milliseconds = null, Func<DateTime> utcNow = null, int deadline = 8000)
        {
            return new PitVisitDelivery(directory, handler, milliseconds ?? Clock(), utcNow ?? (() => DateTime.UtcNow), deadline, true);
        }
        // Share the launch/revocation lock only. Each worker still owns its
        // own lease, journal, cancellation, retry clock and HTTP operation.
        internal PitVisitDelivery OpenSupplements(string directory, HttpMessageHandler handler = null,
            Func<long> milliseconds = null, Func<DateTime> utcNow = null)
        {
            lock (gate)
            {
                if (facts || disposed || supplements != null) throw new InvalidOperationException();
                return supplements = new PitVisitDelivery(directory, handler, milliseconds ?? Clock(),
                    utcNow ?? (() => DateTime.UtcNow), 8000, true, this);
            }
        }

        internal void ObservePair(string key, string json, long? generation, PitVisitDelivery requestedFacts,
            long factGeneration, string connector)
        {
            lock (gate)
            {
                // F2 may rotate both fences while installing a new epoch. Validate
                // the original tickets first, never refresh a stale request.
                bool both = supplements != null && supplements == requestedFacts && generation == fence
                    && factGeneration == supplements.fence && binding == key && key != null;
                ObserveResponse(key, json, generation, connector);
                if (both)
                {
                    try { supplements.ObserveResponse(key, Ready() ? json : null, supplements.fence, connector); }
                    catch (Exception) { supplements.Revoke(); }
                }
            }
        }

        private static Func<long> Clock()
        {
            var timer = Stopwatch.StartNew();
            return () => timer.ElapsedMilliseconds;
        }
        internal PitVisitDelivery(string directory, HttpMessageHandler handler, Func<long> milliseconds, Func<DateTime> utcNow, int deadline = 8000)
            : this(directory, handler, milliseconds, utcNow, deadline, false) { }
        private PitVisitDelivery(string directory, HttpMessageHandler handler, Func<long> milliseconds, Func<DateTime> utcNow, int deadline, bool facts, PitVisitDelivery parent = null)
        {
            this.parent = parent;
            if (parent != null) gate = parent.gate;
            this.facts = facts;
            outstanding = facts ? factsInFlight : visitsInFlight;
            millis = milliseconds; utc = utcNow; deadlineMs = deadline;
            client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }, handler == null)
            {
                Timeout = TimeSpan.FromSeconds(8), MaxResponseContentBufferSize = 4096
            };
            try
            {
                if (string.IsNullOrWhiteSpace(directory) || !Path.IsPathRooted(directory)) throw new IOException();
                file = Path.Combine(directory, facts ? "pit-facts-v1.bin" : "pit-visits-v1.bin");
                Directory.CreateDirectory(directory);
                lease = new FileStream(file + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                File.Delete(file + ".tmp");
                using (var marker = OpenMarker())
                {
                    if (lease.Length != 0 || Revoked(marker)) Retire(marker);
                    else Restore();
                }
                Prune(v => false);
            }
            catch (Exception) { fault = true; rows.Clear(); }
        }

        private bool Ready()
        {
            if (disposed || fault || version == 0 || binding == null) return false;
            if (parent != null && (!parent.Ready() || parent.scope != scope || parent.token != token
                || parent.version != version || parent.epoch != epoch || grantedConnector == null
                || parent.grantedConnector != grantedConnector)) return false;
            long age = millis() - observed;
            return age >= 0 && age < 60000;
        }
        private void Revoke()
        {
            fence++; version = 0; epoch = null; grantedConnector = null;
            supplements?.Revoke();
            if (active != null) active.CancelAfter(0);
        }
        private Uri Target(string url)
        {
            Uri source;
            if (url == null || url.Length > 512 || !Uri.TryCreate(url, UriKind.Absolute, out source)
                || source.Scheme != Uri.UriSchemeHttps || source.UserInfo.Length != 0 || source.Host.Length == 0
                || source.AbsolutePath != "/functions/v1/simhub-ingest-v3" || source.Query.Length != 0 || source.Fragment.Length != 0
                || !source.IsWellFormedOriginalString()) return null;
            return new Uri(source, facts ? "/functions/v1/simhub-pit-facts-v1" : "/functions/v1/simhub-pit-visits-v1");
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
        internal bool PurgeRevoked()
        {
            lock (gate)
            {
                if (disposed) return false;
                Revoke();
                binding = token = scope = null;
                endpoint = null; established = false;
                return Purge();
            }
        }
        internal void ObserveResponse(string bindingKey, string responseJson, long? generation = null, string connector = null)
        {
            lock (gate)
            {
                if (disposed || binding == null || bindingKey != binding) return;
                using (var permission = CheckMarker()) if (permission == null) return;
                // Compare and install under the same lock as HTTP revocation.
                if ((facts && !generation.HasValue) || (generation.HasValue && generation.Value != fence)) return;
                string updated = null; int policy = 0; bool denied = false;
                try
                {
                    policy = Wire.Capability(bindingKey, responseJson, out updated, out denied);
                    if (facts && policy != 0 && !PitFactWire.Granted(responseJson, updated)) policy = 0;
                }
                catch (Exception) { policy = 0; }
                if (!Ready() || policy == 0 || policy != version || updated != epoch) Revoke();
                if (denied) { Purge(); supplements?.Purge(); }
                if (policy == 0) return;
                version = policy; epoch = updated; observed = millis();
                Version.TryParse(connector, out grantedConnector);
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
            return !facts && Admit(bindingKey, bodyJson, null, null);
        }
        internal bool EnqueueFact(string bindingKey, long captureGeneration, string parentJson, PitFactWire.Payload payload)
        {
            return facts && Admit(bindingKey, parentJson, captureGeneration, payload);
        }
        private bool Admit(string bindingKey, string bodyJson, long? generation, PitFactWire.Payload payload)
        {
            lock (gate)
            {
                if (!Ready() || fault || binding != bindingKey) return false;
                Visit visit;
                if (facts && generation != fence) return false;
                try
                {
                    visit = facts ? PitFactWire.Encode(bodyJson, payload, scope, token, utc()) : Wire.Parse(bodyJson, scope, token);
                }
                catch (Exception) { return false; }
                if (!Matches(visit) || Expired(visit)) return false;
                var prior = rows.Find(v => v.Uid == visit.Uid);
                if (prior != null)
                    using (var permission = CheckMarker())
                        return permission != null && !prior.Blocked && prior.Json == visit.Json && Ready();
                if (rows.Count >= Capacity)
                {
                    // Expiry must remain durable even if the new admission fails.
                    // Otherwise reclaim blocked slots in the admission snapshot,
                    // without publishing an intermediate journal or dropping a fence.
                    if (!rows.Exists(v => v.Blocked)) Prune(v => false);
                    else return ReplaceBlocked(visit);
                }
                if (fault || rows.Count >= Capacity || !Ready()) return false;
                rows.Add(visit);
                if (Save()) return true;
                rows.Remove(visit); return false;
            }
        }

        private bool ReplaceBlocked(Visit visit)
        {
            var replacement = new List<Visit>(Capacity);
            bool expired = false;
            foreach (var row in rows)
            {
                if (Expired(row)) expired = true;
                else if (!row.Blocked) replacement.Add(row);
            }
            if (expired)
            {
                rows.Clear();
                rows.AddRange(replacement);
                if (!Save()) return false;
            }
            else
            {
                using (var permission = CheckMarker()) if (permission == null) return false;
            }
            if (!Ready()) return false;
            replacement.Add(visit);
            if (!Save(replacement)) return false;
            rows.Clear();
            rows.AddRange(replacement);
            return true;
        }

        internal void Pump(TaskScheduler scheduler = null)
        {
            lock (gate)
            {
                if (disposed || fault || !work.IsCompleted || rows.Count == 0) return;
                var now = millis();
                Visit row = null;
                if (Ready())
                    lock (outstanding)
                        if (outstanding.Count < Capacity)
                            row = rows.Find(v => !v.Blocked && v.Due <= now && !outstanding.Contains(v.Uid) && Matches(v));
                if (row == null && now < nextSweep) return;
                nextSweep = now + 60000;
                var ticket = fence;
                scheduler = scheduler ?? TaskScheduler.Default;
                // The outer task ends when Deliver returns its Task: SendAsync has
                // started (or the attempt was abandoned). Only work tracks the ACK.
                // Snapshot one launch under the shared gate, never a moving backlog.
                var before = parent?.launch;
                var dispatch = before != null && !before.IsCompleted
                    ? before.ContinueWith(_ => Deliver(row, ticket), CancellationToken.None,
                        TaskContinuationOptions.DenyChildAttach, scheduler)
                    : Task.Factory.StartNew(() => Deliver(row, ticket), CancellationToken.None,
                        TaskCreationOptions.DenyChildAttach, scheduler);
                if (!facts && row != null) launch = dispatch;
                work = dispatch.Unwrap();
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
                int status = 0; bool ack = false, denied = false, upgrade = false, reserved = false;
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
                        lock (outstanding)
                        {
                            if (outstanding.Count >= Capacity || !outstanding.Add(row.Uid)) return;
                            reserved = true;
                        }
                        active = cancel;
                        cancel.CancelAfter(deadlineMs);
                        using (var parentPermission = parent?.CheckMarker())
                        using (var permission = CheckMarker())
                        {
                            if ((parent != null && parentPermission == null) || permission == null || !Current(row, ticket)) return;
                            // Keep this before the first await: Pump orders linked HTTP starts here.
                            pending = client.SendAsync(request, HttpCompletionOption.ResponseContentRead, cancel.Token);
                        }
                    }
                    // Some handlers ignore cancellation during body reads. Stop
                    // waiting without launching the same UID twice or allowing
                    // a late result to touch this journal (even after restart).
                    if (await Task.WhenAny(pending, Task.Delay(deadlineMs)).ConfigureAwait(false) != pending)
                    {
                        reserved = false; // Transfer exclusive release to the drain.
                        _ = Drain(pending, row.Uid, outstanding);
                        lock (gate) if (Current(row, ticket)) Complete(row, 0, false);
                        return;
                    }
                    using (var response = await pending.ConfigureAwait(false))
                    {
                        status = (int)response.StatusCode;
                        if (status == 200 || status == 403 || status == 426)
                        {
                            var data = await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                            if (status == 200) ack = data.Length <= 4096 && (facts
                                ? PitFactWire.Ack(Wire.Utf8.GetString(data), row.Uid) : Wire.Ack(Wire.Utf8.GetString(data), row.Uid));
                            else if (status == 403) denied = data.Length <= 4096 && Wire.Error(Wire.Utf8.GetString(data), "policy_denied");
                            else upgrade = data.Length <= 4096 && Wire.Error(Wire.Utf8.GetString(data), "connector_update_required");
                        }
                    }
                }
                catch (Exception) { /* Network, malformed or oversized reply: no evidence of commit. */ }
                finally
                {
                    lock (gate)
                    {
                        if (active == cancel) active = null;
                        if (reserved) lock (outstanding) outstanding.Remove(row.Uid);
                        if (reserved && denied && ticket == fence && !cancel.IsCancellationRequested)
                        {
                            // Expiring readiness cannot invalidate a proven denial.
                            Revoke(); Purge(); supplements?.Purge();
                        }
                        else if (reserved && Current(row, ticket))
                        {
                            if (cancel.IsCancellationRequested) Complete(row, 0, false);
                            else if (upgrade && grantedConnector != null && row.Connector < grantedConnector)
                            {
                                // The immutable older payload cannot be upgraded. The
                                // negotiated running version still has its own grant.
                                row.Blocked = true; Save();
                            }
                            else Complete(row, status, ack);
                        }
                    }
                }
            }
        }
        private static async Task Drain(Task<HttpResponseMessage> pending, string uid, HashSet<string> outstanding)
        {
            try { (await pending.ConfigureAwait(false)).Dispose(); }
            catch (Exception) { }
            finally { lock (outstanding) outstanding.Remove(uid); }
        }
        private void Complete(Visit row, int status, bool ack)
        {
            if (ack)
            {
                rows.Remove(row);
                if (!Save() && Matches(row)) rows.Add(row);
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
                    var json = reader.ReadString();
                    var visit = facts ? PitFactWire.Parse(json, savedScope, null, utc()) : Wire.Parse(json, savedScope, null);
                    visit.Blocked = reader.ReadBoolean();
                    if (rows.Any(r => r.Uid == visit.Uid)) throw new InvalidDataException();
                    rows.Add(visit);
                }
                if (reader.BaseStream.Position != reader.BaseStream.Length) throw new InvalidDataException();
            }
        }
        // The lifetime lease protects the snapshot. The short exclusive marker
        // serializes revocation with restore, commit and HTTP start across hosts.
        // Never wait on a lifetime lease, a response or another host's gate.
        private FileStream OpenMarker()
        {
            if (file == null) throw new IOException();
            for (int attempt = 0; ; attempt++)
            {
                try { return new FileStream(file + ".revoke", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
                catch (IOException) when (attempt < 20) { Thread.Sleep(5); }
            }
        }
        private bool Revoked(FileStream marker)
        {
            if (marker.Length != 0) return true;
            // File.Exists also returns false for access and I/O errors.
            try { File.GetAttributes(file + ".pending"); return true; }
            catch (FileNotFoundException) { return false; }
        }
        // Only the lease holder may clear markers, and only after unlink.
        private void Retire(FileStream marker)
        {
            rows.Clear();
            File.Delete(file);
            File.Delete(file + ".pending");
            if (lease.Length != 0) { lease.SetLength(0); lease.Flush(true); }
            marker.SetLength(0); marker.Flush(true);
        }
        private FileStream CheckMarker()
        {
            if (fault || disposed || lease == null) return null;
            FileStream marker = null;
            try
            {
                marker = OpenMarker();
                if (!Revoked(marker)) return marker;
                Revoke();
                Retire(marker);
            }
            catch (Exception) { retryPurge = true; fault = true; }
            marker?.Dispose();
            return null;
        }
        private bool Purge()
        {
            rows.Clear();
            if (disposed) return false;
            try
            {
                using (var marker = OpenMarker())
                {
                    marker.WriteByte(1); marker.Flush(true);
                    // A non-writer leaves a durable tombstone; it must never
                    // delete or rewrite another host's snapshot itself.
                    if (lease != null) Retire(marker);
                }
                // Only recover a failure originating in this revocation path.
                // Lease, restore and ordinary snapshot errors remain fail-closed.
                if (lease != null && retryPurge) fault = false;
                retryPurge = false;
                return true;
            }
            catch (Exception)
            {
                if (!fault && lease != null) retryPurge = true;
                fault = true;
                // A stuck synchronous launch can outlast the bounded wait.
                // Leave a fail-safe for restart, but never certify generation
                // reuse without the serialized fence. No snapshot access here.
                try
                {
                    if (lease != null) { lease.SetLength(1); lease.Flush(true); }
                    else if (file != null)
                        using (var pending = new FileStream(file + ".pending", FileMode.OpenOrCreate, FileAccess.Write, FileShare.None))
                        { pending.WriteByte(1); pending.Flush(true); }
                }
                catch (Exception) { }
                return false;
            }
        }
        private void Prune(Predicate<Visit> remove)
        {
            if (lease == null || disposed) return;
            if (rows.RemoveAll(v => Expired(v) || remove(v)) > 0) Save();
        }
        private bool Save(List<Visit> snapshot = null)
        {
            snapshot = snapshot ?? rows;
            try
            {
                if (snapshot.Count == 0)
                {
                    using (var permission = CheckMarker())
                    {
                        if (permission == null) return false;
                        File.Delete(file); return true;
                    }
                }
                byte[] data;
                using (var stream = new MemoryStream())
                using (var writer = new BinaryWriter(stream, Wire.Utf8))
                {
                    writer.Write(snapshot.Count);
                    foreach (var row in snapshot) { writer.Write(row.Scope); writer.Write(row.Json); writer.Write(row.Blocked); }
                    writer.Flush(); data = Protect(stream.ToArray(), true);
                }
                if (data.Length > MaxFile) throw new InvalidDataException();
                using (var output = new FileStream(file + ".tmp", FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    output.Write(data, 0, data.Length); output.Flush(true);
                }
                using (var permission = CheckMarker())
                {
                    if (permission == null) { File.Delete(file + ".tmp"); return false; }
                    if (File.Exists(file)) File.Replace(file + ".tmp", file, null);
                    else File.Move(file + ".tmp", file);
                }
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
