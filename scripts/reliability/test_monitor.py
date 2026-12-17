import unittest, sqlite3
from monitor import totals, bridge, external, docker

class Monitor(unittest.TestCase):
    def test_external_replay(self):
        import engine
        from monitor import iso
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        good=dict(ok=True,ms=5,error=None)
        history=[dict(at=iso(10000+i*60),check=good if i>=3 else dict(ok=False,error='http',ms=10)) for i in range(5)]
        for t in (10300,10330):
            state=engine.tick(db,dict(at=iso(t),lan=good,public=good,tunnel=4,externalEnabled=True,externalHistory=history))
            self.assertEqual([x['recovery'] for x in engine.pending(db)],[False,True])
            self.assertEqual([x['samples'] for x in state['windows'] if x['source']=='external'],[5,5,5])

    def test_missing_probe_does_not_publish_or_create_outage(self):
        import monitor, engine
        from unittest.mock import patch
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        with patch.object(monitor,'remote',side_effect=TimeoutError), patch.object(monitor,'docker',return_value={}), patch.object(monitor,'external',return_value=[]), patch.object(monitor,'bridge',return_value=dict(published=True,ids=[])) as bridge:
            for _ in range(3):
                with self.assertRaises(SystemExit): monitor.run(db)
            bridge.assert_not_called()
            self.assertEqual(engine.pending(db),[])
            if db.execute("select 1 from sqlite_master where name='observations'").fetchone():
                self.assertEqual(db.execute('select count(*) from observations').fetchone()[0],0)

    def test_rollup(self):
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        data=dict(first=60000, stop=60060, rows=[[1000,'simhub-overlay',409,7]])
        self.assertEqual(totals(db,None),([],None))
        for _ in range(2):
            rows,since=totals(db,data)
            self.assertEqual(rows,[dict(endpoint='simhub-overlay',status=409,count=7)])
            self.assertTrue(since)
        self.assertEqual(totals(db,dict(first=None,stop=60060+86400,rows=[])),([],None))

    def test_live(self):
        import os
        if not os.getenv('REL_SMOKE'):self.skipTest('explicit live checks only')
        self.assertEqual(bridge(None,[]),{'published':False,'ids':[]})
        self.assertTrue(docker(0)['logs']['hits'])
        self.assertTrue(external()[0]['at'])
