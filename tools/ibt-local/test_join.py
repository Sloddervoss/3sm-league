"""Synthetic rows only; no reader or filesystem fixtures."""
import unittest

from ibt_join import summarize


def records():
    for i, pct in enumerate((.99, .01, .25, .50, .75, .99, .01, .02)):
        lap = -1 if i == 0 else int(i >= 6)
        # A repeated clock and a double step with uninterrupted ticks.
        time = 30 + (2 if i == 3 else i) / 60
        lf = (100 + 10*i, -i, 80 if i == 2 else i, i)
        rf = None if i == 4 else lf
        rr = (150, 1, 2, 3) if 1 <= i < 6 else None
        yield (42, 0, i, time, lap, pct, 0, (lf, rf, None, rr))


def anchors(rows):
    return [list(rows[i][:7]) for i in (1, 3, 6)]


def replace(row, field, value):
    return row[:field] + (value,) + row[field+1:]


class JoinTest(unittest.TestCase):
    def setUp(self):
        self.rows = list(records())
        self.keys = anchors(self.rows)

    def reject(self, rows):
        with self.assertRaises(ValueError):
            summarize(iter(rows), self.keys)

    def test_left_weighted_pressure_and_half_open_peaks(self):
        result = summarize(records(), self.keys)
        self.assertEqual(set(result), {'samples', 'durationSeconds', 'wheels'})
        self.assertEqual(result['samples'], 5)
        self.assertAlmostEqual(result['durationSeconds'], 5/60)
        self.assertEqual(set(result['wheels']), {'LF', 'RR'})
        for name, pressure, peaks in [('LF', 132, [-1, 80, 5]), ('RR', 150, [1, 2, 3])]:
            wheel = result['wheels'][name]
            self.assertEqual(set(wheel), {'pressureKPa', 'peakC'})
            self.assertAlmostEqual(wheel['pressureKPa'], pressure)
            self.assertEqual(wheel['peakC'], peaks)
            self.assertTrue(all(type(x) is float for x in wheel['peakC']))

    def test_near_zero_step_and_all_four_corners(self):
        rows = [replace(row, 7, (row[7][0],) * 4) for row in records()]
        rows[3] = replace(rows[3], 3, rows[2][3] + 1e-11)
        result = summarize(rows, anchors(rows))
        self.assertEqual(set(result['wheels']), {'LF', 'RF', 'LR', 'RR'})
        for wheel in result['wheels'].values():
            self.assertAlmostEqual(wheel['pressureKPa'], 132)

    def test_tolerance_inclusive_not_relative(self):
        for field, delta in [(3, .001), (5, .000001)]:
            for sign in (-1, 1):
                keys = anchors(self.rows)
                keys[1][field] += sign * delta
                self.assertEqual(summarize(records(), keys)['samples'], 5)
                keys[1][field] += sign * 1e-10
                with self.assertRaises(ValueError):
                    summarize(records(), keys)

    def test_middle_range(self):
        for pct in (.4, .6, .399, .601):
            rows = self.rows.copy()
            rows[3] = replace(rows[3], 5, pct)
            if .4 <= pct <= .6:
                self.assertEqual(summarize(rows, anchors(rows))['samples'], 5)
            else:
                with self.assertRaises(ValueError):
                    summarize(rows, anchors(rows))

    def test_invalid_or_unordered_anchors(self):
        a, b, c = self.keys
        for keys in (None, (a,b,c), [a,b], [a,b,c,c], [a,b,a], [b,a,c],
                     [a,tuple(b),c], [a,b[:-1],c], [a,b+[0],c],
                     [list(self.rows[2][:7]), b, c], [a,b,list(self.rows[7][:7])]):
            with self.assertRaises(ValueError):
                summarize(records(), keys)
        for field, value in [(0, 43), (1, 1), (2, 2), (3, float('nan')), (4, 1),
                             (5, float('inf')), (6, 1), (6, False), (6, None), (3, 10**500)]:
            keys = anchors(self.rows)
            keys[1][field] = value
            with self.assertRaises(ValueError):
                summarize(records(), keys)

    def test_missing_player_even_if_matching(self):
        for player in (-1, None, False, 0.0):
            rows = [replace(row, 6, player) for row in records()]
            with self.assertRaises(ValueError):
                summarize(rows, anchors(rows))

    def test_ambiguity_and_missing_boundaries(self):
        r = self.rows
        for rows in ([], r[1:], r[:6], r+r, r+[r[3]], r[:2]+r[3:], r[:3]+r[2:]):
            self.reject(rows)

    def test_unanchored_discontinuities(self):
        for i, field, value in [(2,0,43), (2,1,1), (2,2,7), (2,4,1), (2,6,1),
                                (0,5,.80), (0,4,0), (5,5,.89), (5,4,1), (4,5,.49),
                                (2,3,31), (2,3,30.04), (4,3,30.03), (2,5,float('nan'))]:
            with self.subTest(i=i, field=field):
                rows = self.rows.copy()
                rows[i] = replace(rows[i], field, value)
                self.reject(rows)

    def test_drift_and_clock_gap(self):
        for step in (0, .005, .025, .04):
            rows = [replace(r, 3, i*step) for i, r in enumerate(records())]
            with self.assertRaises(ValueError):
                summarize(rows, anchors(rows))

    def test_incomplete_or_invalid_wheels(self):
        self.reject([replace(r, 7, (None,)*4) for r in records()])
        for wheels in [(), (None,)*3, ((1,2,3),)*4, ((1,2,3,float('nan')),)*4]:
            rows = self.rows.copy()
            rows[2] = replace(rows[2], 7, wheels)
            self.reject(rows)


if __name__ == '__main__':
    unittest.main()
