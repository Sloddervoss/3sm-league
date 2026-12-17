namespace ThreeSM.EnduranceConnector
{
    // Only the capture scheduler opens a transport. A late HTTP completion cannot
    // switch it back. No frame, token, wall clock or retry task is retained.
    internal sealed class IngestRejectionGate
    {
        private readonly object _gate = new object();
        private string _session;
        private int _rejected;
        private long _until;

        internal bool Defer(string session, long elapsedMs)
        {
            lock (_gate)
            {
                if (_session != session)
                {
                    _session = session;
                    _rejected = 0;
                    _until = 0;
                }
                return elapsedMs < _until;
            }
        }

        internal void Record(string session, int status, long elapsedMs)
        {
            // The mixed sender reports 0 on transport failure; no HTTP response broke the streak.
            if (status == 0) return;
            lock (_gate)
            {
                if (session != _session) return;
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
