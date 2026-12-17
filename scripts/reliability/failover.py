"""One controlled primary drain. Refuse when SimHub users are active."""
import subprocess, time, hashlib, requests

def ssh(host,cmd):
    return subprocess.check_output(['ssh','-oBatchMode=yes','-oConnectTimeout=4',host,cmd],timeout=45,text=True).strip()

def check():
    nonce=str(time.time_ns())
    home=requests.get('https://3stripemotorsport.cc/?rel2drain='+nonce,timeout=5)
    api=requests.get('https://api.3stripemotorsport.cc/functions/v1/simhub-version?rel2drain='+nonce,timeout=5)
    if home.status_code!=200 or api.status_code!=200 or not api.json().get('sha256') or hashlib.sha256(home.content).hexdigest()!=expected:
        raise RuntimeError('response mismatch')
    print(nonce,home.status_code,api.status_code)

if __name__=='__main__':
    expected=ssh('3sm-web','curl -fsS -H "Host: 3stripemotorsport.cc" http://localhost/ | sha256sum').split()[0]
    check()
    traffic=ssh('3sm-docker',"set -e; data=$(journalctl CONTAINER_NAME=supabase-kong -o cat --since '2 minutes ago' --no-pager); printf '%s' \"$data\" | awk '/HTTP\\//{n++} /POST \\/functions\\/v1\\/simhub-ingest/{m++} END{print n+0,m+0}'")
    n,active=map(int,traffic.split())
    if n==0 or active:
        raise SystemExit('deferred: live telemetry')
    ssh('3sm-docker','systemctl is-enabled 3sm-replica && curl -fsS localhost:20242/ready && curl -fsS localhost:20242/metrics | grep -Fx "cloudflared_tunnel_ha_connections 4"')
    ssh('3sm-web','systemctl is-active cloudflared && curl -fsS localhost:20241/metrics | grep -Fx "cloudflared_tunnel_concurrent_requests_per_tunnel 0"')
    ssh('3sm-web','systemd-run --unit=rel2-rescue --collect --on-active=45s /usr/bin/systemctl start cloudflared')
    try:
        ssh('3sm-web','systemctl stop cloudflared && test "$(systemctl is-active cloudflared)" = inactive')
        for _ in range(4):check()
        ssh('3sm-web','test "$(systemctl is-active cloudflared)" = inactive')
    finally:
        ssh('3sm-web','systemctl start cloudflared && systemctl is-active cloudflared')
    check()
