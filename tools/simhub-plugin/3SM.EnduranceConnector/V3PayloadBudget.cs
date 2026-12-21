using System;
using System.Collections.Generic;
using System.Text;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>Uitkomst van één budgetbeslissing; de plugin logt alleen de stages.</summary>
    public sealed class V3PayloadBudgetResult
    {
        public string Body { get; set; }
        public List<string> Stages { get; set; }
        public int OriginalBytes { get; set; }
        public int FinalBytes { get; set; }
    }

    /// <summary>
    /// Pure snoeiregel voor het V3-frame. Geen SimHub-referentie, zodat de net8-tests
    /// precies dezelfde volgorde bewijzen als de net48-plugin gebruikt.
    ///
    /// Volgorde is bewust: eerst de optionele automodellen (additief, cosmetisch),
    /// daarna karkastemperaturen en het pitEntry-anker. Pas bij verdere overschrijding
    /// vervallen metadata, losse rondetijden en als laatste niet-player-rijen. Nooit
    /// de kern, pitVisits of de meet-/ACK-batch (die wordt pas hierna samengesteld).
    /// </summary>
    public static class V3PayloadBudget
    {
        /// <summary>
        /// Vaste ruimte die voor de pace-root gereserveerd blijft. De pace-capture
        /// wordt na de envelope toegevoegd en heeft een eigen wire-limiet van 4096 B;
        /// optionele automodellen mogen die ruimte niet opeten.
        /// </summary>
        public const int PaceReserveBytes = 4096;

        // Mixed planning checks even the empty series. Injection replaces the two
        // braces of Batch with one separator; production already declares both headers.
        private static readonly int SeriesBytes = MeasurementJson.Bytes(MeasurementJson.Batch(null, null)) - 1;

        public static V3PayloadBudgetResult Trim(
            TelemetryEnvelopeV3 envelope,
            Func<TelemetryEnvelopeV3, string> serialize,
            int maxBytes)
        {
            if (envelope == null) throw new ArgumentNullException("envelope");
            if (serialize == null) throw new ArgumentNullException("serialize");
            if (maxBytes <= 0) throw new ArgumentOutOfRangeException("maxBytes");
            maxBytes = Math.Min(maxBytes, MeasurementFramePlanner.MaxFrameBodyBytes);

            var body = serialize(envelope);
            var original = Encoding.UTF8.GetByteCount(body);
            var result = new V3PayloadBudgetResult
            {
                Body = body,
                Stages = new List<string>(),
                OriginalBytes = original,
                FinalBytes = original,
            };

            // 1. Optionele modelstrings. Eén begrensde string per rij (max 120 in de
            // producent); nullen kost geen rij, geen player en geen meting. Ook als
            // het frame nog net onder maxBytes past, mogen de namen de vaste
            // pace-reserve niet verkleinen.
            var hasCarNames = false;
            if (envelope.Opponents != null)
            {
                for (var i = 0; i < envelope.Opponents.Length; i++)
                {
                    var opponent = envelope.Opponents[i];
                    if (opponent != null && opponent.CarName != null) { hasCarNames = true; break; }
                }
            }
            var carNameLimit = maxBytes > PaceReserveBytes ? maxBytes - PaceReserveBytes : 0;
            if (envelope.SchemaRevision != 0 && envelope.Capabilities != null)
                maxBytes -= SeriesBytes;
            if (original <= maxBytes && (!hasCarNames || original <= carNameLimit)) return result;

            // Only detach paths we write. The same snapshot may still be needed by
            // the legacy fallback; tyre anchors can survive into subsequent ticks.
            envelope = envelope.ShallowCopy();
            if (envelope.Opponents != null)
                envelope.Opponents = Array.ConvertAll(envelope.Opponents, row => row?.ShallowCopy());
            if (envelope.Tyres != null)
            {
                envelope.Tyres = envelope.Tyres.ShallowCopy();
                envelope.Tyres.PitEntry = envelope.Tyres.PitEntry?.ShallowCopy();
            }

            // Optional clocks must never displace a visit, core data or the pace reserve.
            if (envelope.Tyres?.WearEvidenceV1 != null)
            {
                envelope.Tyres.WearEvidenceV1 = null;
                body = serialize(envelope);
                result.Stages.Add("wearEvidenceV1");
                var bytes = Encoding.UTF8.GetByteCount(body);
                if (bytes <= maxBytes && (!hasCarNames || bytes <= carNameLimit)) return Finish(result, body);
            }
            if (hasCarNames)
            {
                for (var i = 0; i < envelope.Opponents.Length; i++)
                {
                    if (envelope.Opponents[i] != null) envelope.Opponents[i].CarName = null;
                }
                body = serialize(envelope);
                result.Stages.Add("carName");
                if (Encoding.UTF8.GetByteCount(body) <= maxBytes)
                    return Finish(result, body);
            }

            // 2. Karkastemperaturen (ook in het pitEntry-anker).
            if (envelope.Tyres != null && (envelope.Tyres.CarcassTempC != null
                || (envelope.Tyres.PitEntry != null && envelope.Tyres.PitEntry.CarcassTempC != null)))
            {
                envelope.Tyres.CarcassTempC = null;
                if (envelope.Tyres.PitEntry != null) envelope.Tyres.PitEntry.CarcassTempC = null;
                body = serialize(envelope);
                result.Stages.Add("karkas");
                if (Encoding.UTF8.GetByteCount(body) <= maxBytes)
                    return Finish(result, body);
            }

            // 3. Het pitEntry-anker.
            if (envelope.Tyres != null && envelope.Tyres.PitEntry != null)
            {
                envelope.Tyres.PitEntry = null;
                body = serialize(envelope);
                result.Stages.Add("pitEntry");
                if (Encoding.UTF8.GetByteCount(body) <= maxBytes) return Finish(result, body);
            }

            var rows = envelope.Opponents;
            if (rows != null)
            {
                // Preserve stable IDs, numbers, classes, timing and the player's labels.
                if (Array.Exists(rows, r => r != null && (r.IRating != null || r.SafetyRating != null || r.LicenseClass != null)))
                {
                    foreach (var row in rows)
                    {
                        if (row == null) continue;
                        row.IRating = null;
                        row.SafetyRating = null;
                        row.LicenseClass = null;
                    }
                    result.Stages.Add("ratings");
                    body = serialize(envelope);
                    if (Encoding.UTF8.GetByteCount(body) <= maxBytes) return Finish(result, body);
                }
                foreach (var row in rows)
                {
                    if (row == null || row.IsPlayer) continue;
                    row.TeamName = null;
                    row.DriverName = null;
                }
                result.Stages.Add("opponentLabels");
                body = serialize(envelope);
                if (Encoding.UTF8.GetByteCount(body) <= maxBytes) return Finish(result, body);
            }

            // lapTimes is best-effort, NOT the durable lapSummaries outbox. Keep
            // whole records only, in capture order. Never shorten an identifier.
            var laps = envelope.LapTimes;
            if (laps != null)
            {
                result.Stages.Add("lapTimes");
                body = FitPrefix(laps.Count, maxBytes, count =>
                {
                    envelope.LapTimes = count == 0 ? null : laps.GetRange(0, count);
                    return serialize(envelope);
                });
                if (Encoding.UTF8.GetByteCount(body) <= maxBytes) return Finish(result, body);
            }
            if (rows != null && rows.Length > 0)
            {
                result.Stages.Add("opponents");
                body = FitPrefix(rows.Length, maxBytes, count =>
                {
                    envelope.Opponents = Array.FindAll(rows, row => row != null && (row.IsPlayer || count-- > 0));
                    return serialize(envelope);
                });
            }
            return Finish(result, body);
        }

        // Each additional complete record increases UTF-8 length. If even the
        // minimum is too large, leave the sender's hard rejection guard in charge.
        private static string FitPrefix(int length, int limit, Func<int, string> render)
        {
            var best = render(0);
            if (Encoding.UTF8.GetByteCount(best) > limit) return best;
            var low = 0;
            while (low + 1 < length)
            {
                var mid = low + (length - low) / 2;
                var candidate = render(mid);
                if (Encoding.UTF8.GetByteCount(candidate) > limit) length = mid;
                else { best = candidate; low = mid; }
            }
            return best;
        }

        private static V3PayloadBudgetResult Finish(V3PayloadBudgetResult result, string body)
        {
            result.Body = body;
            result.FinalBytes = Encoding.UTF8.GetByteCount(body);
            return result;
        }
    }
}
