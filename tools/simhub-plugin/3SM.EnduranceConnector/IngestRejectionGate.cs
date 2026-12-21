namespace ThreeSM.EnduranceConnector
{
    internal static class V3DispatchGap
    {
        internal static bool Defer(long lastDispatchTicks, long nowTicks, long frequency)
        {
            // Round up: the first tick at or beyond 400 ms is eligible.
            long minimumTicks = (frequency * 400L + 999L) / 1000L;
            return lastDispatchTicks >= 0 && nowTicks - lastDispatchTicks < minimumTicks;
        }
    }

    // Only the capture scheduler opens a transport. A late HTTP completion cannot
    // switch it back. No frame, token, wall clock or retry task is retained.
    internal sealed class IngestRejectionGate
    {
        private readonly object _gate = new object();
        private string _session;
        private int _rejected;
        private long _until;
        private bool _required;
        private long _nextCheck;

        internal bool UpdateRequired { get { lock (_gate) return _required; } }

        internal void ResetPairing()
        {
            lock (_gate)
            {
                _session = null;
                _required = false;
                _until = 0;
                _rejected = 0;
            }
        }

        // Separate from the POST budget. A policy change can arrive just after a
        // normal version check. Reuse the normal verified update path, never a URL
        // or a version supplied by the rejection itself.
        internal bool TakeUpdateCheck(long elapsedMs)
        {
            lock (_gate)
            {
                if (!_required || elapsedMs < _nextCheck) return false;
                _nextCheck = elapsedMs + 15 * 60000;
                return true;
            }
        }

        internal bool Defer(string session, long elapsedMs)
        {
            lock (_gate)
            {
                if (_session != session)
                {
                    _session = session;
                    _rejected = 0;
                    if (!_required) _until = 0;
                }
                if (elapsedMs < _until) return true;
                // Reserve at admission: even a timeout without any HTTP response
                // must not reopen the normal cadence. Never queue a retry frame.
                if (_required) _until = elapsedMs + 60000;
                return false;
            }
        }

        internal void Record(string session, int status, long elapsedMs, bool updateRequired = false)
        {
            // The mixed sender reports 0 on transport failure; no HTTP response broke the streak.
            if (status == 0) return;
            lock (_gate)
            {
                if (session != _session) return;
                if (status == 403 && updateRequired)
                {
                    _required = true;
                    _rejected = 0;
                    _until = elapsedMs + 60000;
                    return;
                }
                if (_required && (status < 200 || status >= 300)) return;
                _required = false;
                if (status != 422)
                {
                    _rejected = 0;
                    _until = 0;
                    return;
                }
                if (_rejected < 4) _rejected++;
                if (_rejected >= 3) _until = elapsedMs + (_rejected == 3 ? 2000 : 5000);
            }
        }
    }
}
