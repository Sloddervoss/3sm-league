using System;
using System.Collections.Generic;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>
    /// Eén waarneming uit één SDK-tick, zoals de meetlaag hem nodig heeft.
    ///
    /// Alles is nullable en <c>null</c> betekent "deze tick leverde dit kanaal niet".
    /// Nooit 0 als vervanging: 0 is een meting (nul brandstof, nul versnelling) en
    /// een verzonnen 0 verpest later elk gemiddelde.
    ///
    /// Deze klasse heeft geen SimHub-referentie; de plugin vult hem uit
    /// <c>GameData</c> en de ruwe SDK-lezer, de tests vullen hem synthetisch.
    /// </summary>
    public sealed class TelemetrySample
    {
        /// <summary>Moment van de waarneming (UTC). Bepaalt de echte tijdsintervallen.</summary>
        public DateTime ObservedAtUtc { get; set; }

        /// <summary>SDK-tick uit de iRacing-header. Twee keer dezelfde tick = één meting.</summary>
        public long? SdkTick { get; set; }

        /// <summary>iRacing-sessietijd in seconden. Alleen voor grenzen, nooit voor intervallen.</summary>
        public double? SessionTimeSeconds { get; set; }

        public int? LapNumber { get; set; }

        public double? TrackTempC { get; set; }
        public double? AirTempC { get; set; }
        public double? FuelLitres { get; set; }
        public double? LatAccelG { get; set; }
        public double? LongAccelG { get; set; }

        /// <summary>Sessie waarin de waarneming is gedaan; nooit de afleversessie.</summary>
        public string ObservedSessionId { get; set; }

        /// <summary>Lokaal segmentsignaal (sessiewissel binnen dezelfde run).</summary>
        public string SegmentId { get; set; }

        /// <summary>
        /// T13-S2B: optionele capture-identiteit. Alleen de sampler-facing
        /// aansluiting vult dit; een ontbrekende waarde betekent onbekend en
        /// levert nooit een observation.
        /// </summary>
        public ObservationPairingBinding ObservationPairingBinding { get; set; }

        /// <summary>
        /// T13-S2B: de context zoals die bij deze tick bekend is. De sampler
        /// bevriest de eerste waarde voor de rij; latere waarden kunnen alleen
        /// de fuelstapketen breken, nooit de rijcontext bijwerken.
        /// </summary>
        public ObservationLapContext ObservationLapContext { get; set; }

        public string CurrentDriverName { get; set; }
        // Simulator source ID, never the paired account owner.
        public string CurrentDriverId { get; set; }
        public int ObservationSchemaVersion { get; set; }
        public bool LineV1Enabled { get; set; }
        internal LineSignals Line { get; set; }
        internal TelemetrySample LineSnapshot() { return (TelemetrySample)MemberwiseClone(); }
        public bool? ResetOrTow { get; set; }
        public double? ResetSourceTime { get; set; }
        public double? ResetSourceLap { get; set; }

        /// <summary>Ruwe SDK <c>OnPitRoad</c>, geen SimHub-fallback naar false.</summary>
        public bool? OnPitRoad { get; set; }

        public bool? InPitStall { get; set; }

        /// <summary>Ruwe <c>PitSvFlags</c>-bitmasker; interpretatie gebeurt in PitServiceTracker.</summary>
        public int? PitServiceFlagsRaw { get; set; }

        /// <summary>Gevraagde brandstof in liters (<c>PitSvFuel</c>).</summary>
        public double? RequestedFuelLitres { get; set; }

        /// <summary>Aantal gebruikte bandensets (<c>TireSetsUsed</c>), als de sim het levert.</summary>
        public int? TyreSetsUsed { get; set; }

        /// <summary>Wear-lezing in procenten rest, of null als de sim niets gaf.</summary>
        public WearReading Wear { get; set; }

        /// <summary>Kopie met een ander tijdstip; handig in tests.</summary>
        public TelemetrySample At(DateTime utc)
        {
            var copy = (TelemetrySample)MemberwiseClone();
            copy.ObservedAtUtc = utc;
            return copy;
        }
    }

    /// <summary>Instellingen van de accumulator. De waarden zijn contractgrenzen.</summary>
    public sealed class LapAccumulatorOptions
    {
        /// <summary>
        /// Groter gat dan dit wordt niet geïnterpoleerd: het telt als dekkingstekort
        /// in <c>maxGapSeconds</c> en de meetduur blijft staan. Gelijk aan
        /// <see cref="CoverageRules.MaxGapSeconds"/>, zodat "complete" haalbaar blijft.
        /// </summary>
        public double MaxIntegrationGapSeconds = CoverageRules.MaxGapSeconds;

        public static LapAccumulatorOptions Default()
        {
            return new LapAccumulatorOptions();
        }
    }

    /// <summary>
    /// Dekking en statistiek van één metriekgroep binnen één ronde.
    ///
    /// <c>validDurationSeconds</c> is de som van de ECHTE intervallen waarin de groep
    /// meetbaar was; een gat groter dan de drempel draagt niets bij, maar verhoogt wel
    /// <c>maxGapSeconds</c>. Zo is "120 s gemeten in een ronde van 180 s" zichtbaar
    /// als dekking en niet als volledigheid.
    /// </summary>
    internal sealed class CoverageTracker
    {
        private int _sampleCount;
        private double _validDurationSeconds;
        private double _maxGapSeconds;
        private DateTime? _firstPresentUtc;
        private DateTime? _lastPresentUtc;

        public void Mark(bool present, DateTime atUtc, double dtSeconds, bool integrate)
        {
            if (!present) return;
            _sampleCount++;
            if (!_firstPresentUtc.HasValue) _firstPresentUtc = atUtc;
            if (_lastPresentUtc.HasValue)
            {
                var gap = (atUtc - _lastPresentUtc.Value).TotalSeconds;
                if (gap > _maxGapSeconds) _maxGapSeconds = Clamp(gap);
            }
            _lastPresentUtc = atUtc;
            if (integrate && dtSeconds > 0) _validDurationSeconds = Clamp(_validDurationSeconds + dtSeconds);
        }

        public bool HasSamples { get { return _sampleCount > 0; } }

        public MeasurementCoverageGroupDto ToDto(DateTime start, DateTime end)
        {
            if (_sampleCount == 0) return null;
            // De grenstick hoort bij de volgende ronde. Tel de afstand tot die
            // grens wel als gat, maar integreer geen waarde van de volgende ronde.
            var edgeGap = Math.Max((_firstPresentUtc.Value - start).TotalSeconds,
                (end - _lastPresentUtc.Value).TotalSeconds);
            return new MeasurementCoverageGroupDto
            {
                ValidDurationSeconds = Math.Round(Clamp(_validDurationSeconds), 3, MidpointRounding.AwayFromZero),
                SampleCount = _sampleCount,
                MaxGapSeconds = Math.Round(Math.Max(_maxGapSeconds, Clamp(edgeGap)), 3, MidpointRounding.AwayFromZero)
            };
        }

        private static double Clamp(double value)
        {
            if (value < 0 || double.IsNaN(value)) return 0;
            return value > CoverageRules.MaxCoverageSeconds ? CoverageRules.MaxCoverageSeconds : value;
        }
    }

    /// <summary>
    /// Min/max en een tijdsgewogen gemiddelde van één kanaal. Het gemiddelde weegt
    /// met de echte intervallen; zijn er (nog) geen intervallen, dan is het het
    /// ongewogen gemiddelde van de waargenomen waarden. Min en max komen altijd
    /// rechtstreeks uit een waarneming en zijn nooit geïnterpoleerd.
    /// </summary>
    internal sealed class ChannelStatistics
    {
        private int _count;
        private double _min;
        private double _max;
        private double _sum;
        private double _weightedSum;
        private double _weight;

        public void Add(double value, double dtSeconds)
        {
            if (double.IsNaN(value) || double.IsInfinity(value)) return;
            if (_count == 0)
            {
                _min = value;
                _max = value;
            }
            else
            {
                if (value < _min) _min = value;
                if (value > _max) _max = value;
            }
            _count++;
            _sum += value;
            if (dtSeconds > 0)
            {
                _weightedSum += value * dtSeconds;
                _weight += dtSeconds;
            }
        }

        public int Count { get { return _count; } }
        public double? Min { get { return _count == 0 ? (double?)null : _min; } }
        public double? Max { get { return _count == 0 ? (double?)null : _max; } }

        public double? Mean
        {
            get
            {
                if (_count == 0) return null;
                if (_weight > 0) return _weightedSum / _weight;
                // Geen enkel interval: het gemiddelde van de losse waarnemingen, geen gok.
                return _sum / _count;
            }
        }
    }

    /// <summary>
    /// Accumulator voor één ronde. De ronde begint bij de eerste geaccepteerde tick en
    /// eindigt bij de grenstik (rondewissel) of bij een sessiewissel/reset.
    ///
    /// Wat hier bewust NIET gebeurt: interpoleren over een gat, brandstofverbruik
    /// afleiden uit een integraal waarin getankt is, of een gemiddelde publiceren
    /// zonder dekking van de eigen groep.
    /// </summary>
    public sealed class LapAccumulator
    {
        private readonly LapAccumulatorOptions _options;
        private readonly int _lapNumber;
        private readonly DateTime _startedAtUtc;
        private readonly string _segmentId;
        private readonly string _firstDriverName;
        private readonly ObservationLapCapture _observation;
        private readonly string _frozenObservedSessionId;
        private readonly bool _hasFrozenObservedSession;
        private readonly List<string> _pitVisitIds = new List<string>();
        private readonly List<string> _wearObservationIds = new List<string>();
        private readonly CoverageTracker _temperature = new CoverageTracker();
        private readonly CoverageTracker _fuel = new CoverageTracker();
        private readonly CoverageTracker _load = new CoverageTracker();
        private readonly ChannelStatistics _trackTemp = new ChannelStatistics();
        private readonly ChannelStatistics _airTemp = new ChannelStatistics();

        private TelemetrySample _previous;
        private DateTime _lastAtUtc;
        private bool _driverChanged;
        private bool _pitLap;
        private double? _fuelStart;
        private double? _fuelEnd;
        private double _fuelIntegral;
        private double _absLatIntegral;
        private double _latSquaredIntegral;
        private double _absLongIntegral;
        private double? _maxAbsLat;
        private double? _fuelAddedObserved;
        private bool _unknownPitExitFuel;
        private int _fuelIntervals;
        private int _latIntervals;
        private int _longIntervals;

        public LapAccumulator(int lapNumber, DateTime startedAtUtc, string segmentId, string driverName,
            LapAccumulatorOptions options)
            : this(lapNumber, startedAtUtc, segmentId, driverName, options, false, null, null, null, false)
        {
        }

        /// <summary>
        /// T13-S2B: de echte samplerroute. <paramref name="freezeObservedSession"/>
        /// is true voor elk door de sampler gemaakt aggregaat; de waarde mag null
        /// zijn en wordt dan als "onbekend" bevroren in plaats van later gevuld.
        /// </summary>
        internal LapAccumulator(int lapNumber, DateTime startedAtUtc, string segmentId, string driverName,
            LapAccumulatorOptions options, bool observationCaptureEnabled,
            ObservationPairingBinding observationPairingBinding, ObservationLapContext observationLapContext,
            string frozenObservedSessionId, bool freezeObservedSession)
        {
            _lapNumber = lapNumber;
            _startedAtUtc = startedAtUtc;
            _lastAtUtc = startedAtUtc;
            _segmentId = segmentId;
            _firstDriverName = driverName;
            _options = options ?? LapAccumulatorOptions.Default();
            _frozenObservedSessionId = frozenObservedSessionId;
            _hasFrozenObservedSession = freezeObservedSession;
            _observation = new ObservationLapCapture(observationCaptureEnabled, observationPairingBinding,
                observationLapContext, frozenObservedSessionId, segmentId);
        }

        public int LapNumber { get { return _lapNumber; } }
        public DateTime StartedAtUtc { get { return _startedAtUtc; } }
        public DateTime LastSampleUtc { get { return _lastAtUtc; } }
        public string SegmentId { get { return _segmentId; } }
        public string FirstDriverName { get { return _firstDriverName; } }
        public bool DriverChanged { get { return _driverChanged; } }
        public bool PitLap { get { return _pitLap; } }

        /// <summary>
        /// Verwerkt één geaccepteerde tick. <paramref name="dtSeconds"/> is het echte
        /// interval sinds de vorige geaccepteerde tick; het wordt hier niet herberekend
        /// uit sessietijd, want sessietijd staat stil in de pit en in pauzes.
        /// </summary>
        public void Add(TelemetrySample sample)
        {
            Add(sample, sample != null && sample.ObservedAtUtc.Kind == DateTimeKind.Utc);
        }

        /// <summary>
        /// Verwerkt één geaccepteerde tick. <paramref name="timestampUtcKnown"/>
        /// is de provenance van vóór de legacy UTC-normalisatie; false betekent
        /// dat deze tick nooit als observationfeit mag doorgaan.
        /// </summary>
        internal void Add(TelemetrySample sample, bool timestampUtcKnown)
        {
            if (sample == null) return;
            var dt = _previous == null ? 0.0 : (sample.ObservedAtUtc - _lastAtUtc).TotalSeconds;
            if (double.IsNaN(dt) || dt < 0) dt = 0;
            var usable = _previous != null && dt > 0 && dt <= _options.MaxIntegrationGapSeconds;

            var hasTemperature = sample.TrackTempC.HasValue || sample.AirTempC.HasValue;
            // Alleen een kanaal met twee eindpunten bewijst een meetinterval.
            var trackInterval = usable && _previous.TrackTempC.HasValue && sample.TrackTempC.HasValue;
            var airInterval = usable && _previous.AirTempC.HasValue && sample.AirTempC.HasValue;
            _temperature.Mark(hasTemperature, sample.ObservedAtUtc, dt, trackInterval || airInterval);
            if (sample.TrackTempC.HasValue) _trackTemp.Add(sample.TrackTempC.Value, trackInterval ? dt : 0);
            if (sample.AirTempC.HasValue) _airTemp.Add(sample.AirTempC.Value, airInterval ? dt : 0);

            var hasFuel = sample.FuelLitres.HasValue;
            var fuelInterval = usable && _previous.FuelLitres.HasValue && hasFuel;
            _fuel.Mark(hasFuel, sample.ObservedAtUtc, dt, fuelInterval);
            if (hasFuel)
            {
                if (!_fuelStart.HasValue) _fuelStart = sample.FuelLitres.Value;
                _fuelEnd = sample.FuelLitres.Value;
                if (fuelInterval)
                {
                    // Trapezium over het niveau; dit is de niveau-integraal, niet het verbruik.
                    _fuelIntegral += (_previous.FuelLitres.Value + sample.FuelLitres.Value) / 2.0 * dt;
                    _fuelIntervals++;
                }
            }

            var hasLoad = sample.LatAccelG.HasValue || sample.LongAccelG.HasValue;
            var latInterval = usable && _previous.LatAccelG.HasValue && sample.LatAccelG.HasValue;
            var longInterval = usable && _previous.LongAccelG.HasValue && sample.LongAccelG.HasValue;
            _load.Mark(hasLoad, sample.ObservedAtUtc, dt, latInterval || longInterval);
            if (sample.LatAccelG.HasValue)
            {
                var lateral = Math.Abs(sample.LatAccelG.Value);
                if (!_maxAbsLat.HasValue || lateral > _maxAbsLat.Value) _maxAbsLat = lateral;
                if (latInterval)
                {
                    var previousLateral = Math.Abs(_previous.LatAccelG.Value);
                    _absLatIntegral += (previousLateral + lateral) / 2.0 * dt;
                    var currentSquared = sample.LatAccelG.Value * sample.LatAccelG.Value;
                    var previousSquared = _previous.LatAccelG.Value * _previous.LatAccelG.Value;
                    _latSquaredIntegral += (previousSquared + currentSquared) / 2.0 * dt;
                    _latIntervals++;
                }
            }
            if (longInterval)
            {
                _absLongIntegral += (Math.Abs(_previous.LongAccelG.Value) + Math.Abs(sample.LongAccelG.Value)) / 2.0 * dt;
                _longIntervals++;
            }

            if (sample.OnPitRoad == true) _pitLap = true;
            if (!_driverChanged && !string.IsNullOrWhiteSpace(_firstDriverName)
                && !string.IsNullOrWhiteSpace(sample.CurrentDriverName)
                && !string.Equals(_firstDriverName.Trim(), sample.CurrentDriverName.Trim(), StringComparison.Ordinal))
            {
                _driverChanged = true;
            }

            _previous = sample;
            _lastAtUtc = sample.ObservedAtUtc;
            _observation.AddAccepted(sample, timestampUtcKnown);
        }

        /// <summary>
        /// De capture-fence wordt door de sampler op elke tick aangeboden, ook op
        /// ticks die niet geaccepteerd worden. Dit telt geen sample en maakt geen
        /// feit; het kan alleen een latere observation weigeren.
        /// </summary>
        internal void ObservePairing(ObservationPairingBinding current)
        {
            _observation.ObservePairing(current);
        }

        /// <summary>Een pitbezoek dat deze ronde raakt (context, geen identiteit).</summary>
        public void NotePitVisit(string pitVisitId, double? fuelAddedLitresObserved)
        {
            if (MeasurementIds.IsLocalId(pitVisitId) && !_pitVisitIds.Contains(pitVisitId)) _pitVisitIds.Add(pitVisitId);
            if (fuelAddedLitresObserved >= 0)
            {
                _pitLap = true;
                _fuelAddedObserved = (_fuelAddedObserved ?? 0) + fuelAddedLitresObserved.Value;
            }
        }

        // A context-only ID is not a departure. Only an unmeasured departure
        // invalidates the sum, irrespective of the order of visits on this lap.
        internal void NotePitExit(string pitVisitId, double? fuel)
        {
            _unknownPitExitFuel |= !fuel.HasValue;
            NotePitVisit(pitVisitId, fuel);
        }

        /// <summary>Een wear-waarneming die binnen deze ronde is gedaan.</summary>
        public void NoteWearObservation(string eventUid)
        {
            if (MeasurementIds.IsUid(eventUid) && !_wearObservationIds.Contains(eventUid)) _wearObservationIds.Add(eventUid);
        }

        public bool HasSamples { get { return _previous != null; } }

        /// <summary>
        /// Sluit de ronde. <paramref name="extraReasons"/> zijn redenen die de
        /// volledigheid aantoonbaar ondermijnen (sessiewissel, reset, ontbrekende
        /// ronde). Ze komen in <c>invalidReasons</c> en zetten <c>complete</c> op false.
        /// </summary>
        public LapAggregate Close(DateTime endedAtUtc, string[] extraReasons)
        {
            var ended = endedAtUtc < _startedAtUtc ? _startedAtUtc : endedAtUtc;
            var coverage = new MeasurementLapCoverageDto
            {
                Temperature = _temperature.ToDto(_startedAtUtc, ended),
                Fuel = _fuel.ToDto(_startedAtUtc, ended),
                Load = _load.ToDto(_startedAtUtc, ended)
            };
            if (coverage.Temperature == null && coverage.Fuel == null && coverage.Load == null) coverage = null;

            var verdict = CoverageRules.Evaluate(coverage, _startedAtUtc, ended);
            var reasons = new List<string>(verdict.Reasons);
            if (extraReasons != null)
            {
                foreach (var reason in extraReasons)
                {
                    if (!string.IsNullOrEmpty(reason) && !reasons.Contains(reason)) reasons.Add(reason);
                }
            }
            if (reasons.Count > MeasurementContract.MaxInvalidReasons)
                reasons.RemoveRange(MeasurementContract.MaxInvalidReasons, reasons.Count - MeasurementContract.MaxInvalidReasons);

            var aggregate = new LapAggregate
            {
                LapNumber = _lapNumber,
                StartedAtUtc = _startedAtUtc,
                EndedAtUtc = ended,
                SegmentId = _segmentId,
                DriverName = _driverChanged ? null : _firstDriverName,
                DriverChanged = _driverChanged ? true : (bool?)null,
                PitLap = _pitLap ? true : (bool?)null,
                Coverage = coverage,
                Complete = reasons.Count == 0,
                InvalidReasons = reasons.Count == 0 ? null : reasons.ToArray(),
                TrackTempCMean = _trackTemp.Mean,
                TrackTempCMin = _trackTemp.Min,
                TrackTempCMax = _trackTemp.Max,
                AirTempCMean = _airTemp.Mean,
                FuelStartLitres = _fuelStart,
                FuelEndLitres = _fuelEnd,
                FuelLevelIntegralLitreSeconds = _fuelIntervals > 0 ? (double?)_fuelIntegral : null,
                FuelAddedLitresObserved = _unknownPitExitFuel ? null : _fuelAddedObserved,
                AbsLatAccelIntegralGSeconds = _latIntervals > 0 ? (double?)_absLatIntegral : null,
                LatAccelSquaredIntegralG2Seconds = _latIntervals > 0 ? (double?)_latSquaredIntegral : null,
                MaxAbsLatAccelG = _maxAbsLat,
                AbsLongAccelIntegralGSeconds = _longIntervals > 0 ? (double?)_absLongIntegral : null,
                SampleCount = coverage == null ? (int?)null : CoverageRules.TotalSamples(coverage),
                MaxGapSeconds = coverage == null ? (double?)null : CoverageRules.MaxGap(coverage),
                ValidDurationSeconds = coverage == null ? (double?)null : CoverageRules.MaxDuration(coverage),
                PitVisitIds = _pitVisitIds.Count == 0 ? null : _pitVisitIds.ToArray(),
                WearObservationIds = _wearObservationIds.Count == 0 ? null : _wearObservationIds.ToArray(),
                HasFrozenObservedSession = _hasFrozenObservedSession,
                FrozenObservedSessionId = _frozenObservedSessionId,
                ObservationPairingBinding = _observation.Enabled ? _observation.PairingBinding : null,
                ObservationContext = _observation.Enabled ? _observation.LapContext : null,
                ObservationResult = _observation.Close(_startedAtUtc, ended, extraReasons)
            };
            return aggregate;
        }
    }

    /// <summary>
    /// Uitkomst van één gesloten ronde, klaar om een duurzame identiteit te krijgen.
    /// Geen <c>summaryUid</c> hier: die maakt de outbox/pipeline één keer, zodat een
    /// herverzending dezelfde ronde niet opnieuw identificeert.
    /// </summary>
    public sealed class LapAggregate
    {
        public int LapNumber { get; set; }
        public DateTime? StartedAtUtc { get; set; }
        public DateTime? EndedAtUtc { get; set; }
        public string SegmentId { get; set; }
        public string DriverName { get; set; }
        public bool? DriverChanged { get; set; }
        public bool? PitLap { get; set; }
        public MeasurementLapCoverageDto Coverage { get; set; }
        public bool Complete { get; set; }
        public string[] InvalidReasons { get; set; }
        public double? TrackTempCMean { get; set; }
        public double? TrackTempCMin { get; set; }
        public double? TrackTempCMax { get; set; }
        public double? AirTempCMean { get; set; }
        public double? FuelStartLitres { get; set; }
        public double? FuelEndLitres { get; set; }
        public double? FuelLevelIntegralLitreSeconds { get; set; }
        public double? FuelAddedLitresObserved { get; set; }
        public double? AbsLatAccelIntegralGSeconds { get; set; }
        public double? LatAccelSquaredIntegralG2Seconds { get; set; }
        public double? MaxAbsLatAccelG { get; set; }
        public double? AbsLongAccelIntegralGSeconds { get; set; }
        public int? SampleCount { get; set; }
        public double? MaxGapSeconds { get; set; }
        public double? ValidDurationSeconds { get; set; }
        public string[] PitVisitIds { get; set; }
        public string[] WearObservationIds { get; set; }

        /// <summary>
        /// T13-S2B: true voor elk door de echte sampler gemaakt aggregaat. De
        /// waarde <see cref="FrozenObservedSessionId"/> mag dan null zijn en wordt
        /// niet vervangen door een latere afleversessie.
        /// </summary>
        public bool HasFrozenObservedSession { get; set; }

        /// <summary>De sessiestring zoals die bij StartLap bekend was (of null).</summary>
        public string FrozenObservedSessionId { get; set; }

        /// <summary>Onveranderlijke capture-fence van StartLap.</summary>
        public ObservationPairingBinding ObservationPairingBinding { get; set; }

        /// <summary>Onveranderlijke beschrijvende context van StartLap.</summary>
        public ObservationLapContext ObservationContext { get; set; }

        /// <summary>
        /// Uitkomst van de pure observation-core, of een lokale weigering. Null
        /// betekent dat observation voor deze ronde niet is ingeschakeld.
        /// </summary>
        public ObservationCaptureResult ObservationResult { get; set; }

        /// <summary>
        /// Koppelt een pitbezoek aan deze ronde. Het bezoek-ID is context; de
        /// waargenomen brandstoftoevoer telt maar op één ronde (de ronde waarin de
        /// delta is waargenomen), ook als het bezoek zelf over de finishlijn liep.
        /// </summary>
        public void NotePitVisit(string pitVisitId, double? fuelAddedLitresObserved)
        {
            if (MeasurementIds.IsLocalId(pitVisitId))
            {
                PitLap = true;
                var current = PitVisitIds ?? new string[0];
                var list = new List<string>(current);
                if (!list.Contains(pitVisitId)) list.Add(pitVisitId);
                PitVisitIds = list.ToArray();
            }
            if (fuelAddedLitresObserved.HasValue && fuelAddedLitresObserved.Value > 0)
            {
                PitLap = true;
                FuelAddedLitresObserved = (FuelAddedLitresObserved ?? 0) + fuelAddedLitresObserved.Value;
            }
        }

        /// <summary>Voegt de wear-waarneming van een anker toe aan deze ronde.</summary>
        public void NoteWearObservation(string eventUid)
        {
            if (!MeasurementIds.IsUid(eventUid)) return;
            var current = WearObservationIds ?? new string[0];
            var list = new List<string>(current);
            if (!list.Contains(eventUid)) list.Add(eventUid);
            WearObservationIds = list.ToArray();
        }

        public MeasurementLapSummaryRecord ToSummary(string summaryUid, string summaryId, string observedSessionId)
        {
            // Bewaar ook een onvolledige rij, zonder statistiek die bij nul
            // meetduur de hele rij door Validate() zou laten afwijzen.
            var temperature = CoverageRules.Has(Coverage, CoverageRules.GroupTemperature);
            var load = CoverageRules.Has(Coverage, CoverageRules.GroupLoad);
            return new MeasurementLapSummaryRecord
            {
                SummaryUid = summaryUid,
                SummaryId = summaryId,
                SegmentId = SegmentId,
                ObservedSessionId = HasFrozenObservedSession ? FrozenObservedSessionId : observedSessionId,
                LapNumber = LapNumber,
                StartedAtUtc = StartedAtUtc,
                EndedAtUtc = EndedAtUtc,
                CurrentDriverName = DriverName,
                DriverChanged = DriverChanged,
                PitLap = PitLap,
                Complete = Complete,
                InvalidReasons = InvalidReasons,
                TrackTempCMean = temperature ? TrackTempCMean : null,
                TrackTempCMin = temperature ? TrackTempCMin : null,
                TrackTempCMax = temperature ? TrackTempCMax : null,
                AirTempCMean = temperature ? AirTempCMean : null,
                FuelStartLitres = FuelStartLitres,
                FuelEndLitres = FuelEndLitres,
                FuelLevelIntegralLitreSeconds = FuelLevelIntegralLitreSeconds,
                FuelAddedLitresObserved = FuelAddedLitresObserved,
                AbsLatAccelIntegralGSeconds = AbsLatAccelIntegralGSeconds,
                LatAccelSquaredIntegralG2Seconds = LatAccelSquaredIntegralG2Seconds,
                MaxAbsLatAccelG = load ? MaxAbsLatAccelG : null,
                AbsLongAccelIntegralGSeconds = AbsLongAccelIntegralGSeconds,
                Coverage = Coverage,
                SampleCount = SampleCount,
                MaxGapSeconds = MaxGapSeconds,
                ValidDurationSeconds = ValidDurationSeconds,
                PitVisitIds = PitVisitIds,
                WearObservationIds = WearObservationIds
            };
        }

        /// <summary>
        /// T13-S2B: expliciete compositie voor een observation-dragende rij.
        /// Alleen de caller die deze ronde in de observation-lane plaatst, gebruikt
        /// dit; de gewone <see cref="ToSummary"/> en de pipeline publiceren nooit
        /// automatisch een observation. Bij een niet-geaccepteerde observation
        /// komt null terug en blijft de ronde legacy.
        /// </summary>
        public MeasurementLapSummaryRecord ToObservationSummary(string summaryUid, string summaryId)
        {
            if (ObservationResult == null || !ObservationResult.HasObservation
                || ObservationResult.Observation == null) return null;
            var record = ToSummary(summaryUid, summaryId,
                HasFrozenObservedSession ? FrozenObservedSessionId : null);
            record.Observation = ObservationResult.Observation;
            return record;
        }
    }
}
