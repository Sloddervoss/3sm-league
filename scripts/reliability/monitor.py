"""One monitor tick. Run on the management host; credentials stay on their owners."""
import concurrent.futures as cf
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shlex
import sqlite3
import subprocess
import time
import requests

ROOT = Path(__file__).resolve().parent


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat().replace('+00:00','Z')


def remote(host, cmd, data, timeout=14):
    r = subprocess.run(['ssh','-oBatchMode=yes','-oConnectTimeout=4',host,cmd],
                       input=data,capture_output=True,timeout=timeout,check=True)
    return json.loads(r.stdout)


def external(last=None):
    cfg=json.loads((Path.home()/'.hermes/rel2-d1.json').read_text())
    if not re.fullmatch(r'https://api\.cloudflare\.com/client/v4/accounts/[a-f0-9]+/d1/database/[a-f0-9-]+/query', cfg['url']):
        raise ValueError('invalid endpoint')
    query={'sql':'select at,payload from checks order by at desc limit 1'}
    if last is not None:
        query={'sql':'select at,payload from checks where at > ? order by at limit 500',
               'params':[datetime.fromtimestamp(last,timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')]}
    r=requests.post(cfg['url'],headers={'Authorization':'Bearer '+cfg['token']},
                    json=query,
                    timeout=(2,4),allow_redirects=False)
    r.raise_for_status()
    rows=r.json()['result'][0]['results']
    return [{'at':row['at'],'check':json.loads(row['payload'])} for row in rows]


def docker(start):
    return remote('3sm-docker','python3 - '+str(int(start)),(ROOT/'docker_metrics.py').read_bytes())


def bridge(snapshot, alerts):
    cmd='cd /opt/3sm/bot && NODE_EXTRA_CA_CERTS=/etc/3sm-bot-api/server.crt node -e '
    return remote('3sm-web',cmd+shlex.quote((ROOT/'bridge.cjs').read_text()),
                  json.dumps(dict(snapshot=snapshot,alerts=alerts)).encode(),11)


def totals(db,logs):
    db.execute('create table if not exists counters(m integer,ep text,status integer,n integer,primary key(m,ep,status))')
    db.execute('create table if not exists coverage(start integer, stop integer)')
    if logs:
        start=logs['first']; end=logs['stop']; floor=end-86400
        prev=db.execute('select start,stop from coverage').fetchone()
        if prev and prev[1]>floor:
            start=max(prev[0],floor)
        db.execute('delete from counters where m<?',(floor//60,))
        db.execute('delete from coverage')
        if start is not None:
            db.execute('insert into coverage values(?,?)',(start,end))
        db.executemany('insert or replace into counters values(?,?,?,?)',logs['rows'])
    db.commit()
    coverage=db.execute('select start from coverage').fetchone()
    if not coverage:return [],None
    rows=db.execute('select ep,status,sum(n) from counters group by ep,status order by sum(n) desc')
    return [dict(endpoint=e,status=s,count=n) for e,s,n in rows],iso(coverage[0])


def run(db):
    import engine
    totals(db,None)

    last=None
    if db.execute("select 1 from sqlite_master where type='table' and name='feed'").fetchone():
        row=db.execute('select last from feed').fetchone()
        if row:last=row[0]
    cursor=db.execute('select stop from coverage').fetchone()
    with cf.ThreadPoolExecutor(3) as pool:
        jobs={'probe':pool.submit(remote,'3sm-web','python3 -',(ROOT/'probe.py').read_bytes(),17),
              'origin':pool.submit(docker,cursor[0] if cursor else 0), 'edge':pool.submit(external,last)}
        parts={}
        for k,f in jobs.items():
            try:parts[k]=f.result()
            except Exception as exc:print(k,type(exc).__name__)
    # The SSH transport is not an API observation. Let the dashboard age
    # and resume from the previous edge and Kong cursors on the next tick.
    if 'probe' not in parts:
        raise SystemExit(1)
    sample=parts['probe']
    origin=parts.get('origin',{}); history=parts.get('edge',[])
    edge=history[-1] if history else {}
    rows,since=totals(db,origin.get('logs')) if origin else ([],None)
    sample.update(replica=origin.get('replica'),replicaEnabled=True,externalEnabled=True,
                  externalHistory=history,simhub=rows,simhubSince=since)
    snapshot=engine.tick(db,sample)
    alerts=list(engine.pending(db))[:6]
    result=bridge(snapshot,alerts)
    for a in alerts:
        if a['id'] in result['ids']:engine.ack(db,a['id'])
    db.commit()
    print(sample['at'], 'published',result['published'],'alerts',len(result['ids']),
          'lan',sample['lan']['ok'],'public',sample['public']['ok'],'external',edge.get('at'),
          'connections',sample['tunnel'],sample['replica'])
    if not result['published'] or len(alerts)!=len(result['ids']) or len(parts)!=3:
        raise SystemExit(1)


if __name__=='__main__':
    with sqlite3.connect('reliability.sqlite') as conn:run(conn)
