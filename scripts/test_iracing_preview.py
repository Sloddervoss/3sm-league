import json
from datetime import datetime, timezone
from pathlib import Path
import runpy
import unittest

base = Path(__file__).parent
parse = runpy.run_path(str(base / 'refresh-iracing-preview.py'))['parse']
assess = runpy.run_path(str(base / 'monitor-iracing-endurance-sync.py'))['assess_preview']


class PreviewTests(unittest.TestCase):
    pdf = """Production Endurance Challenge - 2027 Season 1
Team racing
Races Friday at 19 GMT, Saturday at 7 GMT, Sunday at 18 GMT
Week 1 (2026-12-18)
Tsukuba Circuit - 2000 Full
(2027-04-01 07:10 1x)
"""

    def test_utc_not_sim_time(self):
        self.assertEqual(parse(self.pdf)[0]['starts'], [
            '2026-12-18T19:00:00Z', '2026-12-19T07:00:00Z', '2026-12-20T18:00:00Z'])

    def test_no_guessing(self):
        self.assertFalse(parse(self.pdf.replace('Team racing', 'Solo')))
        for variant in (self.pdf.replace('19 GMT', '20 GMT'), self.pdf.replace('12-18', '12-19')):
            self.assertEqual(parse(variant)[0]['starts'], [])

    def test_monitor(self):
        now = datetime(2026, 12, 12, tzinfo=timezone.utc)
        payload = json.dumps(dict(source='https://members-assets.iracing.com/public/schedulepdf/SeasonSchedule.pdf', rows=parse(self.pdf)))
        good = f'waiting\nsuccess\n{int(now.timestamp())}\n{payload}'
        self.assertEqual(assess(good, now), '')
        for broken in (good.replace('waiting', 'dead'), good.replace('success', 'exit-code'),
                       good.replace(str(int(now.timestamp())), '0'), good.replace('starts', 'missing')):
            self.assertTrue(assess(broken, now))
