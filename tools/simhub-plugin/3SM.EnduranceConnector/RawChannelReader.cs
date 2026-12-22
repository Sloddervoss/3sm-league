using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Reflection;
using System.Runtime.CompilerServices;

namespace ThreeSM.EnduranceConnector
{
    /// <summary>
    /// Leest rauwe iRacing-kanalen op twee routes, met dezelfde nullable-discipline:
    ///
    ///   A. property-pad  <c>DataCorePlugin.GameRawData.Telemetry.&lt;kanaal&gt;</c>
    ///      (aantoonbaar werkend voor scalar-kanalen, net als SessionFlags en PitsOpen)
    ///   B. reflectie      <c>NewData -> RawData -> Telemetry -> &lt;kanaal&gt;</c>
    ///      (bewezen voor het geneste Telemetry-object; PluginManager levert daar null)
    ///
    /// Falen beide, dan is het antwoord null. Nooit 0: 0 is een meting, null is "de sim
    /// zei niets". De PropertyInfo's worden per runtime-type gecachet, zodat dit per tick
    /// geen boomscan of herhaalde reflectie kost.
    /// </summary>
    public sealed class RawChannelReader
    {
        public const string TelemetryPropertyPrefix = "DataCorePlugin.GameRawData.Telemetry.";
        private const BindingFlags MemberFlags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.FlattenHierarchy;
        // Cache metadata, never a value or an intermediate object from a callback.
        // Runtime Type identity also distinguishes equal full names from different assemblies.
        private static readonly Dictionary<Type, Dictionary<string, PropertyInfo>> MemberCache =
            new Dictionary<Type, Dictionary<string, PropertyInfo>>();
        private static readonly ConditionalWeakTable<string, string> PropertyPaths = new ConditionalWeakTable<string, string>();
        private static readonly ConditionalWeakTable<string, string>.CreateValueCallback BuildPath =
            channel => TelemetryPropertyPrefix + channel;
        private static readonly object MemberCacheGate = new object();

        // Every scalar traverses the same few roots. Cache one metadata lookup
        // per hop on this thread, not the result: getters may change mid-tick.
        private struct RootMember
        {
            private Type _type;
            private PropertyInfo _property;

            internal object Read(object target, string name)
            {
                if (target == null) return null;
                if (target is IDictionary) return GetMember(target, name);
                var type = target.GetType();
                if (type != _type)
                {
                    _property = type.GetProperty(name, MemberFlags);
                    _type = type;
                }
                return ReadProperty(target, _property);
            }
        }

        [ThreadStatic] private static RootMember _raw, _telemetry, _session, _driver;

        private object RawData() { return _raw.Read(_newData, "RawData"); }
        private object SessionData() { return _session.Read(RawData(), "SessionData"); }

        private readonly object _newData;
        private readonly Func<string, object> _getProperty;

        public RawChannelReader(object newData, Func<string, object> getProperty)
        {
            _newData = newData;
            _getProperty = getProperty;
        }

        // A state is a discrete SDK enum. Never round 5.9 to a finished race,
        // or fall through to a stale terminal value after a malformed reading.
        public string ReadSessionPhase()
        {
            var state = ReadValue("SessionState") ?? LegacyProperty("SessionData.SessionState");
            if (state != null)
            {
                switch (ExactCode(state))
                {
                    case 1: return "not_in_world";
                    case 2: return "warmup";
                    case 3: return "parade_laps";
                    case 4: return "racing";
                    case 5: return "checkered";
                    case 6: return "cool_down";
                    default: return "unknown";
                }
            }
            switch (ExactCode(LegacyProperty("GamePhase")))
            {
                case 0: return "not_in_world";
                case 1: case 2: return "warmup";
                case 3: case 4: return "parade_laps";
                case 5: case 7: return "racing";
                case 8: return "cool_down";
                default: return "unknown";
            }
        }

        private object LegacyProperty(string path)
        {
            try { return _getProperty == null ? null : _getProperty("DataCorePlugin.GameRawData." + path); }
            catch { return null; }
        }

        private static int ExactCode(object value)
        {
            if (value is bool) return -1;
            if (value is Enum) value = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            var n = ToDouble(value);
            return n.HasValue && n >= 0 && n <= 8 && n.Value == Math.Truncate(n.Value) ? (int)n.Value : -1;
        }

        /// <summary>Numeriek kanaal binnen [minimum, maximum]; daarbuiten of onleesbaar = null.</summary>
        public double? ReadNumber(string channel, double minimum, double maximum)
        {
            var parsed = ToDouble(ReadValue(channel));
            if (!parsed.HasValue) return null;
            var number = parsed.Value;
            if (double.IsNaN(number) || double.IsInfinity(number)) return null;
            if (number < minimum || number > maximum) return null;
            return number;
        }

        /// <summary>Integer-kanaal binnen [minimum, maximum]; niet-integere waarden worden afgerond.</summary>
        public int? ReadInt(string channel, int minimum, int maximum)
        {
            var parsed = ReadNumber(channel, minimum, maximum);
            if (!parsed.HasValue) return null;
            var rounded = (int)Math.Round(parsed.Value, MidpointRounding.AwayFromZero);
            return rounded < minimum || rounded > maximum ? (int?)null : rounded;
        }

        /// <summary>Booleaans kanaal; 0/1 en "true"/"false" worden geaccepteerd.</summary>
        public bool? ReadBool(string channel)
        {
            var value = ReadValue(channel);
            if (value == null) return null;
            if (value is bool) return (bool)value;
            var text = value as string;
            if (text != null)
            {
                bool parsedBoolean;
                if (bool.TryParse(text.Trim(), out parsedBoolean)) return parsedBoolean;
            }
            var number = ToDouble(value);
            if (number.HasValue && !double.IsNaN(number.Value) && !double.IsInfinity(number.Value)) return number.Value != 0;
            return null;
        }

        /// <summary>Tekstkanaal; lege tekst en "unknown" leveren null (SimHub's standaard-sentinel).</summary>
        public string ReadText(string channel)
        {
            var value = ReadValue(channel);
            if (value == null) return null;
            var text = value as string;
            if (text == null)
            {
                var convertible = value as IConvertible;
                if (convertible == null) return null;
                try { text = convertible.ToString(CultureInfo.InvariantCulture); }
                catch { return null; }
            }
            text = text.Trim();
            if (text.Length == 0) return null;
            if (string.Equals(text, "unknown", StringComparison.OrdinalIgnoreCase)) return null;
            return text;
        }

        /// <summary>
        /// Waarde uit de sessie-YAML: <c>NewData.RawData.SessionData.SessionInfo.Sessions[n].&lt;member&gt;</c>.
        /// SessionTrackRubberState is geen telemetriekanaal, dus die komt altijd via dit pad.
        /// </summary>
        public string ReadSessionText(int sessionIndex, string member)
        {
            object node = _newData;
            var path = new[] { "RawData", "SessionData", "SessionInfo", "Sessions" };
            for (var i = 0; i < path.Length && node != null; i++) node = GetMember(node, path[i]);
            if (node == null) return null;
            object session;
            if (!TryIndex(node, sessionIndex, out session) || session == null) return null;
            var value = GetMember(session, member);
            if (value == null) return null;
            var text = value as string;
            if (text == null)
            {
                var convertible = value as IConvertible;
                if (convertible == null) return null;
                try { text = convertible.ToString(CultureInfo.InvariantCulture); }
                catch { return null; }
            }
            text = text.Trim();
            return text.Length == 0 ? null : text;
        }

        // Session YAML is refreshed much less frequently than telemetry. The caller caches
        // the result per session/track configuration; malformed layouts are never guessed.
        /// <summary>
        /// Sectorgrenzen uit de sessiedata. Twee routes, want SimHub levert SessionData
        /// afhankelijk van de versie als objectboom of als YAML-tekst:
        ///   1. objectboom  SessionInfo.SplitTimeInfo.Sectors[].SectorStartPct
        ///   2. YAML-tekst  dezelfde sleutels, maar als tekst geparseerd
        /// Beide falen => null. Nooit een geraden of gelijkmatige verdeling.
        /// </summary>
        public double[] ReadSectorStarts()
        {
            var fromObject = ReadSectorStartsFromObject();
            if (fromObject != null) return fromObject;
            var yaml = ReadSessionYamlText("SplitTimeInfo");
            return yaml == null ? null : ParseSectorStartsFromYaml(yaml);
        }

        private double[] ReadSectorStartsFromObject()
        {
            var root = SessionRoot();
            var split = GetMember(root, "SplitTimeInfo");
            if (split == null) split = GetMember(GetMember(GetMember(_newData, "RawData"), "SessionData"), "SplitTimeInfo");
            var sectors = GetMember(split, "Sectors") as IEnumerable;
            if (sectors == null) return null;
            var starts = new List<double>();
            foreach (var sector in sectors)
            {
                var value = ToDouble(GetMember(sector, "SectorStartPct"));
                if (!ValidSectorStart(value, starts)) return null;
                starts.Add(value.Value);
            }
            return starts.Count > 0 && starts[0] == 0 ? starts.ToArray() : null;
        }

        private static bool ValidSectorStart(double? value, List<double> starts)
        {
            return value.HasValue && !double.IsNaN(value.Value) && !double.IsInfinity(value.Value)
                && value.Value >= 0 && value.Value < 1 && starts.Count < 16
                && (starts.Count == 0 || value.Value > starts[starts.Count - 1]);
        }

        /// <summary>Eerste sessie-YAML die als tekst beschikbaar is en de gevraagde
        /// sectie bevat, of null. SessionData komt afhankelijk van de SimHub-versie
        /// als objectboom of als YAML-tekst; beide routes blijven ondersteund.</summary>
        private string ReadSessionYamlText(string marker)
        {
            var direct = ReadText("SessionData");
            if (ContainsMarker(direct, marker)) return direct;

            object node = _newData;
            foreach (var member in new[] { "RawData", "SessionData" }) node = GetMember(node, member);
            var text = node as string;
            if (ContainsMarker(text, marker)) return text;

            if (_getProperty != null)
            {
                try
                {
                    var value = _getProperty("DataCorePlugin.GameRawData.SessionData") as string;
                    if (ContainsMarker(value, marker)) return value;
                }
                catch { }
            }
            return null;
        }

        private static bool ContainsMarker(string text, string marker)
        {
            return text != null && !string.IsNullOrEmpty(marker)
                && text.IndexOf(marker, StringComparison.Ordinal) >= 0;
        }

        /// <summary>
        /// Leest uitsluitend het SplitTimeInfo-blok uit de sessie-YAML. Bewust geen
        /// algemene YAML-parser: alleen de lijst met SectorStartPct-waarden is nodig en
        /// een halve parser zou meer kunnen breken dan hij oplost.
        /// </summary>
        public static double[] ParseSectorStartsFromYaml(string yaml)
        {
            if (string.IsNullOrEmpty(yaml)) return null;
            var lines = yaml.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            const string Key = "SectorStartPct:";
            var inSplit = false;
            var inSectors = false;
            var splitIndent = -1;
            var sectorIndent = -1;
            var starts = new List<double>();
            var items = 0;
            var itemHasStart = true;
            foreach (var raw in lines)
            {
                var line = raw.TrimEnd();
                if (line.Length == 0) continue;
                var lineIndent = line.Length - line.TrimStart(' ').Length;
                var trimmed = line.TrimStart(' ');
                if (!inSplit)
                {
                    if (trimmed.StartsWith("SplitTimeInfo:", StringComparison.Ordinal)) { inSplit = true; splitIndent = lineIndent; }
                    continue;
                }
                if (lineIndent <= splitIndent) break;
                if (!inSectors)
                {
                    if (trimmed.StartsWith("Sectors:", StringComparison.Ordinal)) { inSectors = true; sectorIndent = lineIndent; }
                    continue;
                }
                var dash = trimmed.StartsWith("-", StringComparison.Ordinal);
                var entry = dash ? trimmed.Substring(1).Trim() : trimmed;
                if (!dash && lineIndent <= sectorIndent) break;

                if (dash)
                {
                    // Een nieuw sectoritem begint: het vorige moet zijn startwaarde hebben gehad,
                    // anders is de lijst onvolledig en dus onbruikbaar.
                    if (items > 0 && !itemHasStart) return null;
                    items++;
                    itemHasStart = false;
                }

                // Exacte sleutel: "NotSectorStartPct:" mag geen grenswaarde opleveren.
                if (!entry.StartsWith(Key, StringComparison.Ordinal)) continue;
                var rawValue = entry.Substring(Key.Length).Trim().Trim('\'', '"');
                double parsed;
                if (!double.TryParse(rawValue, NumberStyles.Float, CultureInfo.InvariantCulture, out parsed)) return null;
                var value = (double?)parsed;
                if (!ValidSectorStart(value, starts)) return null;
                starts.Add(parsed);
                itemHasStart = true;
            }
            if (items == 0) return null;
            if (!itemHasStart) return null;
            // Elke sector in de lijst moet precies één grenswaarde hebben opgeleverd.
            if (items != starts.Count) return null;
            return starts.Count > 0 && starts[0] == 0 ? starts.ToArray() : null;
        }

        public int? ReadWeekendPositiveId(string member)
        {
            var data = GetMember(GetMember(_newData, "RawData"), "SessionData");
            var weekend = GetMember(data, "WeekendInfo") ?? GetMember(SessionRoot(), "WeekendInfo");
            var value = ToDouble(GetMember(weekend, member));
            if (!value.HasValue && _getProperty != null)
            {
                try { value = ToDouble(_getProperty("DataCorePlugin.GameRawData.SessionData.WeekendInfo." + member)); }
                catch { }
            }
            return value.HasValue && value >= 1 && value <= int.MaxValue && value.Value == Math.Floor(value.Value)
                ? (int?)value.Value : null;
        }

        public string ReadTrackConfiguration()
        {
            var weekend = GetMember(SessionRoot(), "WeekendInfo")
                ?? GetMember(GetMember(GetMember(_newData, "RawData"), "SessionData"), "WeekendInfo");
            return Convert.ToString(GetMember(weekend, "TrackID"), CultureInfo.InvariantCulture) + ":"
                + Convert.ToString(GetMember(weekend, "TrackName"), CultureInfo.InvariantCulture) + ":"
                + Convert.ToString(GetMember(weekend, "TrackConfigName"), CultureInfo.InvariantCulture);
        }
        // 2026 S4: CarIdx arrays have 128 slots. Each scalar read is also
        // bounded by the actual channel count, including old 64-slot recordings.
        internal const int CarSlots = 128;
        public Dictionary<string, int> ReadCarIndices()
        {
            var result = new Dictionary<string, int>(StringComparer.Ordinal);
            var drivers = GetMember(DriverRoot(), "Drivers") as IEnumerable;
            if (drivers == null) return result;
            foreach (var driver in drivers)
            {
                var number = Convert.ToString(GetMember(driver, "CarNumber"), CultureInfo.InvariantCulture);
                var index = ToDouble(GetMember(driver, "CarIdx"));
                if (!string.IsNullOrEmpty(number) && index.HasValue && index >= 0 && index < CarSlots && index == Math.Floor(index.Value))
                    result[number] = (int)index.Value;
            }
            return result;
        }
        /// <summary>
        /// Current session drivers, read afresh for each outgoing opponent snapshot.
        /// The object tree has no cross-frame cache: a driver swap must clear the
        /// outgoing driver's ratings. When SessionData is YAML instead of an object
        /// tree, the same block is parsed through the existing YAML route; identical
        /// YAML text is cached because iRacing only rewrites it on a session/driver
        /// change (and changed text always reparses). Car number AND full driver name
        /// must match before these values may be used.
        /// </summary>
        public Dictionary<string, DriverRating> ReadDriverRatings()
        {
            var result = new Dictionary<string, DriverRating>(StringComparer.Ordinal);
            var ambiguous = new HashSet<string>(StringComparer.Ordinal);
            var drivers = GetMember(DriverRoot(), "Drivers") as IEnumerable;

            // Geen objectboom met Drivers: probeer de YAML-route voordat we stil
            // "geen ratings" teruggeven. Een lege maar aanwezige Drivers-lijst valt
            // hier bewust niet terug (oude, geneste data mag niet terugkomen).
            if (drivers == null)
            {
                var yaml = ReadSessionYamlText("DriverInfo");
                if (yaml == null) return result;
                foreach (var identity in OpponentCarName.ParseDriverInfoYamlCached(yaml))
                {
                    var number = identity.CarNumber;
                    var name = identity.UserName;
                    if (string.IsNullOrWhiteSpace(number) || string.IsNullOrWhiteSpace(name) || ambiguous.Contains(number)) continue;
                    if (result.ContainsKey(number)) { result.Remove(number); ambiguous.Add(number); continue; }
                    result[number] = new DriverRating
                    {
                        DriverName = name.Trim(),
                        CarName = identity.CarName,
                    };
                }
                return result;
            }

            foreach (var driver in drivers)
            {
                var number = Convert.ToString(GetMember(driver, "CarNumber"), CultureInfo.InvariantCulture);
                var name = Convert.ToString(GetMember(driver, "UserName"), CultureInfo.InvariantCulture);
                if (string.IsNullOrWhiteSpace(number) || string.IsNullOrWhiteSpace(name) || ambiguous.Contains(number)) continue;
                // Never choose an arbitrary driver if a source supplies multiple entries for one car.
                if (result.ContainsKey(number)) { result.Remove(number); ambiguous.Add(number); continue; }
                var level = RatingInteger(GetMember(driver, "LicLevel"), 1, 28);
                var subLevel = RatingInteger(GetMember(driver, "LicSubLevel"), 0, 499);
                var classes = new[] { "R", "D", "C", "B", "A", "Pro", "WC" };
                result[number] = new DriverRating
                {
                    DriverName = name.Trim(),
                    // Alleen de schermnaam van iRacing; CarPath/CarID en CarClass zijn
                    // geen modelnaam en de auto van de speler is nooit een terugval.
                    CarName = OpponentCarName.Select(
                        Convert.ToString(GetMember(driver, "CarScreenName"), CultureInfo.InvariantCulture),
                        Convert.ToString(GetMember(driver, "CarScreenNameShort"), CultureInfo.InvariantCulture)),
                    IRating = RatingInteger(GetMember(driver, "IRating"), 1, 100000),
                    LicenseClass = level.HasValue ? classes[(level.Value - 1) / 4] : null,
                    SafetyRating = level.HasValue && subLevel.HasValue ? (double?)(subLevel.Value / 100.0) : null,
                };
            }
            return result;
        }

        private static int? RatingInteger(object value, int min, int max)
        {
            if (value is bool) return null;
            var number = ToDouble(value);
            return number.HasValue && !double.IsNaN(number.Value) && !double.IsInfinity(number.Value)
                && number >= min && number <= max && number == Math.Floor(number.Value) ? (int?)number.Value : null;
        }

        public sealed class DriverRating
        {
            public string DriverName { get; set; }
            public string CarName { get; set; }
            public int? IRating { get; set; }
            public double? SafetyRating { get; set; }
            public string LicenseClass { get; set; }
            public bool Matches(string driverName)
            {
                return !string.IsNullOrWhiteSpace(driverName)
                    && string.Equals(DriverName, driverName.Trim(), StringComparison.OrdinalIgnoreCase);
            }
        }

        // This path checks fractions and discrete identities; neither is a boolean.
        internal double? StopNumber(string name, bool driver = false)
        {
            var value = driver ? GetMember(DriverRoot(), name) ?? LegacyProperty("SessionData.DriverInfo." + name)
                               : ReadValue(name);
            if (value is bool) return null;
            var n = ToDouble(value);
            return n.HasValue && !double.IsNaN(n.Value) && !double.IsInfinity(n.Value) ? n : null;
        }

        // Widen typed SDK numbers directly, without formatting them on the host runtime.
        internal static double? CaptureNumber(object value)
        {
            var number = value is bool ? null : ToDouble(value);
            return number.HasValue && number.Value >= 0 && !double.IsInfinity(number.Value) ? number : null;
        }

        internal bool MatchesStopReading(string name, double? normalized)
        {
            return normalized.HasValue && CaptureNumber(ReadValue(name)) == normalized;
        }

        internal bool? StopFlag(string name, bool driver = false)
        {
            var value = driver ? GetMember(DriverRoot(), name) ?? LegacyProperty("SessionData.DriverInfo." + name)
                               : ReadValue(name);
            if (value is bool) return (bool)value;
            var n = ToDouble(value);
            return n == 0 ? (bool?)false : n == 1 ? (bool?)true : null;
        }

        // A second source may veto a reading but must not supply a missing SDK green bit.
        internal bool TryLineFlags(out uint flags)
        {
            flags = 0;
            var value = ReadValue("SessionFlags");
            if (value == null) return true;
            if (value is Enum) value = Convert.ChangeType(value, Enum.GetUnderlyingType(value.GetType()), CultureInfo.InvariantCulture);
            if (value is int) { flags = unchecked((uint)(int)value); return true; }
            var n = CaptureNumber(value);
            if (!n.HasValue || n > uint.MaxValue || n != Math.Truncate(n.Value)) return false;
            flags = (uint)n.Value;
            return true;
        }

        internal bool LineMatchesIfPresent(string name, double expected)
        {
            var value = ReadValue(name);
            return value == null || CaptureNumber(value) == expected;
        }

        // Only cache the parse of this exact immutable string, never a previous
        // player's answer. Weak keys do not retain session text after replacement.
        private sealed class ElectricScalar
        {
            internal string Index;
            internal bool? Electric;
        }
        private static readonly ConditionalWeakTable<string, ElectricScalar> ElectricBySource =
            new ConditionalWeakTable<string, ElectricScalar>();

        // Some SimHub SDK builds omit DriverCarIsElectric from typed DriverInfo.
        // Read only the sibling scalar from this same SessionData.Raw field.
        // Never guess from fuel, a car name, a nested driver row or a prior poll.
        internal bool? PlayerElectric(int player)
        {
            var value = GetMember(DriverRoot(), "DriverCarIsElectric") ?? LegacyProperty("SessionData.DriverInfo.DriverCarIsElectric");
            if (value is bool) return (bool)value;
            if (value != null)
            {
                var flag = ToDouble(value);
                return flag == 0 ? (bool?)false : flag == 1 ? (bool?)true : null;
            }
            var data = GetMember(GetMember(_newData, "RawData"), "SessionData");
            if (data == null) return null;
            var field = data.GetType().GetField("Raw", BindingFlags.Instance | BindingFlags.Public);
            var text = field?.GetValue(data) as string;
            if (string.IsNullOrEmpty(text) || text.Length > 2097152) return null;
            var parsed = ElectricBySource.GetValue(text, ParseElectric);
            return parsed != null && parsed.Index == player.ToString(CultureInfo.InvariantCulture) ? parsed.Electric : null;
        }

        private static ElectricScalar ParseElectric(string text)
        {
            bool found = false, inside = false;
            string index = null;
            bool? electric = null;
            using (var reader = new System.IO.StringReader(text))
            {
                string row;
                while ((row = reader.ReadLine()) != null)
                {
                    if (row.Length == 0) continue;
                    if (row[0] != ' ')
                    {
                        inside = row.TrimEnd() == "DriverInfo:";
                        if (inside && found) return null;
                        found |= inside;
                        continue;
                    }
                    if (!inside) continue;
                    if (row.StartsWith(" Drivers:", StringComparison.Ordinal)) { inside = false; continue; }
                    const string idx = " DriverCarIdx:";
                    const string ev = " DriverCarIsElectric:";
                    if (row.StartsWith(idx, StringComparison.Ordinal))
                    {
                        if (index != null) return null;
                        index = row.Substring(idx.Length).Trim();
                    }
                    if (row.StartsWith(ev, StringComparison.Ordinal))
                    {
                        var token = row.Substring(ev.Length).Trim();
                        if (electric.HasValue || (token != "0" && token != "1")) return null;
                        electric = token == "1";
                    }
                }
            }
            return new ElectricScalar { Index = index, Electric = electric };
        }

        internal double? PlayerClassFuelFraction(int player)
        {
            var drivers = GetMember(DriverRoot(), "Drivers") as IEnumerable;
            if (drivers == null) return null;
            double? result = null;
            foreach (var row in drivers)
            {
                if (RatingInteger(GetMember(row, "CarIdx"), 0, CarSlots - 1) != player) continue;
                if (result.HasValue) return null;
                var value = GetMember(row, "CarClassMaxFuelPct");
                // The SDK prints the fraction as e.g. "0.500 %", NOT "50 %".
                if (value is string) {
                    var text = ((string)value).Trim();
                    if (text.EndsWith("%", StringComparison.Ordinal)) value = text.Substring(0, text.Length - 1);
                }
                result = value is bool ? null : ToDouble(value);
                if (!(result > 0 && result <= 1)) return null;
            }
            return result;
        }

        // The SDK puts DriverInfo beside SessionInfo, not inside it. Keep the old
        // nested shape as a compatibility fallback, never as the preferred source.
        private object DriverRoot()
        {
            return _driver.Read(SessionData(), "DriverInfo")
                ?? GetMember(SessionRoot(), "DriverInfo");
        }

        private object SessionRoot()
        { return GetMember(GetMember(GetMember(_newData, "RawData"), "SessionData"), "SessionInfo"); }

        private object ReadValue(string channel)
        {
            if (string.IsNullOrEmpty(channel)) return null;
            // Route A: property-pad.
            if (_getProperty != null)
            {
                object value;
                try { value = _getProperty(PropertyPaths.GetValue(channel, BuildPath)); }
                catch { value = null; }
                if (value != null) return value;
            }
            // Route B: reflectie op het vaste pad.
            if (_newData == null) return null;
            var telemetry = _telemetry.Read(RawData(), "Telemetry");
            if (telemetry == null) return null;
            return GetMember(telemetry, channel);
        }

        internal static object GetMember(object target, string member)
        {
            if (target == null || string.IsNullOrEmpty(member)) return null;
            var dictionary = target as IDictionary;
            if (dictionary != null) return dictionary.Contains(member) ? dictionary[member] : null;
            var type = target.GetType();
            PropertyInfo property;
            lock (MemberCacheGate)
            {
                Dictionary<string, PropertyInfo> members;
                if (!MemberCache.TryGetValue(type, out members))
                    MemberCache[type] = members = new Dictionary<string, PropertyInfo>(StringComparer.Ordinal);
                if (!members.TryGetValue(member, out property))
                {
                    property = type.GetProperty(member, MemberFlags);
                    members[member] = property; // null ook cachen: ontbrekend blijft ontbrekend
                }
            }
            return ReadProperty(target, property);
        }

        private static object ReadProperty(object target, PropertyInfo property)
        {
            if (property == null || !property.CanRead) return null;
            try { return property.GetValue(target, null); }
            catch { return null; }
        }

        private static bool TryIndex(object collection, int index, out object item)
        {
            item = null;
            if (collection == null || index < 0) return false;
            var list = collection as IList;
            if (list != null)
            {
                if (index >= list.Count) return false;
                item = list[index];
                return true;
            }
            var enumerable = collection as IEnumerable;
            if (enumerable == null) return false;
            var position = 0;
            foreach (var entry in enumerable)
            {
                if (position == index) { item = entry; return true; }
                position++;
            }
            return false;
        }

        private static double? ToDouble(object value)
        {
            if (value == null) return null;
            if (value is double) return (double)value;
            if (value is float) return (float)value;
            if (value is decimal) return (double)(decimal)value;
            if (value is int) return (int)value;
            if (value is long) return (long)value;
            if (value is short) return (short)value;
            if (value is byte) return (byte)value;
            if (value is uint) return (uint)value;
            if (value is ulong) return (ulong)value;
            if (value is bool) return (bool)value ? 1d : 0d;
            var text = value as string;
            if (text == null) return null;
            double parsed;
            if (double.TryParse(text.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out parsed)) return parsed;
            if (double.TryParse(text.Trim(), NumberStyles.Float, CultureInfo.CurrentCulture, out parsed)) return parsed;
            return null;
        }
    }
}
