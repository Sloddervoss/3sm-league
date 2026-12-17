import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

if __package__:
    from .engine import ack, pending, tick
else:
    from engine import ack, pending, tick


GOOD = dict(ok=True, ms=12, dnsMs=2, tlsMs=4, status=200, error=None)
BAD = dict(ok=False, ms=None, dnsMs=None, tlsMs=None, status=None, error='dns')
DAY = 86400


def iso(seconds):
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    return (start + timedelta(seconds=seconds)).isoformat().replace('+00:00', 'Z')


def window(result, source, days=1):
    return next(w for w in result['windows'] if (w['source'], w['days']) == (source, days))


class EngineTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = tmp.name + '/engine.db'
        self.db = sqlite3.connect(self.path)
        self.addCleanup(lambda: self.db.close())

    def restart(self):
        self.db.close()
        self.db = sqlite3.connect(self.path)

    def observe(self, seconds, **changes):
        sample = dict(at=iso(seconds), lan=GOOD, public=GOOD, tunnel=1,
                      replica=None, replicaEnabled=False, external=None,
                      externalAt=None, externalEnabled=False, simhub=[], simhubSince=None)
        return tick(self.db, {**sample, **changes})

    def test_contract(self):
        self.assertEqual(pending(self.db), [])
        rows = [dict(endpoint='upload', status=409, count=3)]
        snapshot = self.observe(60, simhub=rows, simhubSince=iso(0))
        windows = snapshot.pop('windows')
        self.assertEqual(snapshot, dict(at=iso(60), lan=GOOD, public=GOOD, tunnel=1,
                                        replica=None, external=None, simhub=rows,
                                        simhubSince=iso(0), incidents=[]))
        self.assertCountEqual(windows, [dict(source=s, days=d, samples=1, ok=1, p95Ms=12)
                                        for d in (1, 7, 30) for s in ('lan', 'public')])

    def test_real_windows_and_nearest_rank(self):
        for i in range(20):
            self.observe(i, lan=dict(GOOD, ms=20-i))
        result = self.observe(30, lan=BAD)
        self.assertEqual(window(result, 'lan'), dict(days=1, source='lan', samples=21,
                                                     ok=20, p95Ms=19))
        self.observe(2*DAY, lan=BAD)
        result = self.observe(8*DAY, lan=BAD)
        self.assertEqual([window(result, 'lan', d)['samples'] for d in (1, 7, 30)], [1, 2, 23])
        self.assertIsNone(window(result, 'lan')['p95Ms'])
        self.observe(32*DAY)
        self.assertEqual(self.db.execute('SELECT MIN(at) FROM observations').fetchone()[0],
                         datetime.fromisoformat(iso(2*DAY).replace('Z', '+00:00')).timestamp())

    def test_restart_replay_flapping_and_ack(self):
        for i in (0, 30, 30, 60, 90):
            result = self.observe(i, public=GOOD if i == 60 else BAD)
        self.assertEqual(window(result, 'public')['samples'], 4)
        self.assertEqual(result['incidents'], [])
        self.observe(120, public=BAD)
        self.restart()
        self.assertEqual(pending(self.db), [])
        self.observe(150, public=BAD)
        self.observe(180, public=BAD)
        self.restart()
        alert, = pending(self.db)
        self.assertEqual(alert, dict(id=alert['id'], source='public', cause='dns',
                                     recovery=False, at=iso(150)))
        ack(self.db, alert['id'])
        self.restart()
        self.assertEqual(pending(self.db), [])
        self.observe(210)
        self.observe(240, public=BAD)
        self.observe(270)
        self.assertEqual(pending(self.db), [])
        self.restart()
        result = self.observe(300)
        self.assertEqual(result['incidents'], [dict(start=iso(90), end=iso(300),
                                                     source='public', cause='dns')])
        ack(self.db, alert['id'])
        recovery, = pending(self.db)
        self.assertTrue(recovery['recovery'])
        self.assertEqual(recovery['at'], iso(300))

    def test_independent_sources(self):
        for t in (0, 30, 60):
            self.observe(t, tunnel=None, lan=BAD, replicaEnabled=True, replica=0)
        self.assertCountEqual([e['source'] for e in pending(self.db)], ['lan', 'tunnel', 'replica'])
        for t in (90, 120, 150):
            self.observe(t, tunnel=0, replicaEnabled=True, replica=1)
        self.assertCountEqual([e['source'] for e in pending(self.db) if e['recovery']], ['lan', 'replica'])

    def test_external_sparse_replay_then_stale(self):
        for t, remote in [(0, 0), (30, 0), (60, 0), (300, 300), (330, 0)]:
            result = self.observe(t, externalEnabled=True, external=BAD, externalAt=iso(remote))
        self.assertEqual(window(result, 'external')['samples'], 2)
        self.assertEqual(pending(self.db), [])
        self.restart()
        self.observe(600, externalEnabled=True, external=BAD, externalAt=iso(600))
        self.assertEqual(pending(self.db)[0]['cause'], 'dns')
        for t in (900, 930, 960):
            self.observe(t, externalEnabled=True, external=GOOD, externalAt=iso(900))
        self.assertEqual(len(pending(self.db)), 1)
        self.observe(1200, externalEnabled=True, external=GOOD, externalAt=iso(1200))
        result = self.observe(2100, externalEnabled=True)
        self.assertEqual(result['external'], GOOD)
        for t in (2130, 2160, 2190):
            result = self.observe(t, externalEnabled=True, external=GOOD, externalAt=iso(1200))
        self.assertIsNone(result['external'])
        self.assertEqual(window(result, 'external')['samples'], 5)
        self.assertEqual([a['recovery'] for a in pending(self.db)], [False, True, False])
        self.assertEqual(pending(self.db)[-1]['cause'], 'stale')

    def test_missing_external_grace_and_disabled_sources(self):
        for t in (0, 1000, 2000, 3000):
            self.observe(t)
        for t in (4000, 4900, 4930, 4960):
            self.observe(t, externalEnabled=True)
        self.assertEqual(pending(self.db), [])
        self.restart()
        result = self.observe(4990, externalEnabled=True)
        self.assertFalse(any(w['source'] == 'external' for w in result['windows']))
        self.assertEqual([e['cause'] for e in pending(self.db)], ['stale'])
        for t in (5020, 5050):
            result = self.observe(t, externalEnabled=True, external=GOOD, externalAt=iso(t-300))
        self.assertEqual(result['incidents'][0]['end'], iso(5050))

    def test_failed_tick_rolls_back_observations_and_alert(self):
        self.db.isolation_level = None
        self.observe(0, lan=BAD)
        self.observe(30, lan=BAD)
        with self.assertRaises(KeyError):
            self.observe(60, lan=BAD, public={})
        self.assertEqual(pending(self.db), [])
        result = self.observe(60)
        self.assertEqual(window(result, 'lan')['ok'], 1)

    def test_bounded_history_preserves_active_incident(self):
        for t in range(125):
            result = self.observe(t, tunnel=0, lan=BAD if t % 5 < 3 else GOOD)
        self.assertEqual(len(result['incidents']), 20)
        self.assertIn('tunnel', [i['source'] for i in result['incidents']])
        result = self.observe(32*DAY, tunnel=0)
        self.assertEqual(len(result['incidents']), 1)
        self.assertIsNone(result['incidents'][0]['end'])


if __name__ == '__main__':
    unittest.main()
