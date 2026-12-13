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

    def test_outages_preserve_schedule(self):
        verified = runpy.run_path(str(base / 'refresh-iracing-preview.py'))['verified']
        rows = parse(self.pdf)
        for bad in ([], [dict(rows[0], starts=[])], [dict(rows[0], starts=rows[0]['starts'][:1])], [dict(rows[0],track='Other')]):
            self.assertFalse(verified(bad,rows,'2026-12-13'))
        self.assertTrue(verified(rows,rows,'2026-12-13'))
        self.assertFalse(verified(rows,rows,'2027-01-01'))

    def test_review_only(self):
        draft = runpy.run_path(str(base / 'monitor-iracing-endurance-sync.py'))['drafts']
        rows=[['a','A',2027,1],['a','A',2028,2],['b','B',2027,3]]
        self.assertEqual([r['slug'] for r in draft(rows,2028)],['b'])
        self.assertEqual(draft(rows,2029)[0],dict(slug='a',title='A',basis=2028,target=2029,month=2,status='review'))

    def test_false_success(self):
        check = runpy.run_path(str(base / 'monitor-iracing-endurance-sync.py'))['assess']
        now=datetime(2027,1,1,tzinfo=timezone.utc)
        for state in ('success','partial'):
            data=dict(finished_at=now.isoformat(),status=state,coverage=['6635:12/36:roster_pending'])
            self.assertIn('roster_pending',check('waiting\nsuccess\n'+json.dumps(data),now))
