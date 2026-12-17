"""Run over SSH on the origin. Return only aggregate counters, no URLs or clients."""
import collections

import json
import re
import subprocess
import time
import urllib.request


def collect(start, stop):
    counter = collections.Counter()
    cmd = ['journalctl', 'CONTAINER_NAME=supabase-kong', '--since', '@'+str(start),
           '--until', '@'+str(stop), '--no-pager', '-o', 'short-unix']
    hits = 0
    first = None
    pattern = re.compile(rb'^([0-9]+)\.\d+ .*?"[A-Z]+ /functions/v1/(simhub-(?:ingest-v3|diagnostic|overlay|control|version))(?:\?[^ ]*)? HTTP/[^ ]+" ([45]\d\d) ')
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as proc:
        assert proc.stdout is not None
        for line in proc.stdout:
            if b' HTTP/' not in line or not line[:1].isdigit():
                continue
            stamp = int(line.partition(b'.')[0]); hits += 1
            if first is None:
                first = stamp
            m = pattern.match(line)
            if m and start <= stamp < stop:
                counter[stamp // 60, m[2].decode(), int(m[3])] += 1
    if proc.returncode:
        raise RuntimeError('journal unavailable')
    return dict(first=first, hits=hits, stop=stop, rows=[[*k,v] for k,v in counter.items()])


def main():
    import sys
    try:
        with urllib.request.urlopen('http://127.0.0.1:20242/metrics',timeout=2) as res:
            match = re.search(rb'^cloudflared_tunnel_ha_connections (\d+)$',res.read(),re.M)
            count = int(match[1]) if match else None
    except Exception:
        count = None
    stop = int(time.time()) // 60 * 60
    start = max(stop-86400,int(sys.argv[1]))
    logs = collect(start,stop) if start < stop else None
    print(json.dumps(dict(replica=count,logs=logs)))

if __name__ == '__main__':
    main()
