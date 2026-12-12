#!/usr/bin/env python3
"""Read-only monitor for the twice-daily 3SM iRacing catalog import."""
import argparse
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import shlex
import subprocess
import time

REMOTE = (
    'systemctl show 3sm-iracing-endurance-sync.timer -p SubState --value && '
    'systemctl show 3sm-iracing-endurance-sync.service -p Result --value && '
    'journalctl -u 3sm-iracing-endurance-sync.service -n 40 --no-pager -o cat'
)

# The public proxy can replace a 502 response with its own page. Read the
# recorded run over the internal path then, not the previous successful JSON.
DB_REMOTE = "docker exec supabase-db psql -XAt -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c " + shlex.quote("begin read only; set local statement_timeout='3s'; select json_build_object('status',status,'finished_at',finished_at,'errors',case when error_summary is null then json_build_array() else json_build_array(error_summary) end) from public.endurance_iracing_sync_runs where finished_at is not null order by started_at desc limit 1; rollback;")


def run_remote(host, command):
    return subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, command], capture_output=True, text=True, timeout=15, check=True).stdout


def assess_failed_run(db, now):
    candidate = next((line for line in db.splitlines() if line.startswith('{')), None)
    if candidate is None or json.loads(candidate).get('status') not in ('partial', 'failed'):
        return 'De laatste import is mislukt; geen recent foutdetail beschikbaar.'
    return assess('waiting\nexit-code\n' + candidate, now)


def assess(text, now):
    timer, result, *log = text.splitlines()
    if timer != 'waiting' and timer != 'running':
        return 'De importtimer draait niet.'
    runs = []
    for line in log:
        if line.startswith('{'):
            try:
                payload = json.loads(line)
                if 'finished_at' in payload:
                    runs.append(payload)
            except (TypeError, ValueError):
                pass
    if not runs:
        return 'Geen afgeronde import gevonden in het journaal.'
    run = runs[-1]
    try:
        ended = datetime.fromisoformat(run['finished_at'].replace('Z', '+00:00'))
    except (AttributeError, ValueError):
        return 'De laatste import heeft geen geldige eindtijd.'
    if now - ended > timedelta(hours=15):
        return 'Geen afgeronde import in de afgelopen 15 uur.'
    signals = [str(x) for field in ('errors', 'warnings') for x in (run.get(field) or []) if isinstance(x, str)]
    actionable = [s for s in signals if s.startswith('season_mapping:') or not s.startswith('geen bevestigd aankomend event')]
    if (result != 'success' or run.get('status') != 'success' or actionable):
        detail = '\n'.join(f'- {s[:750]}' for s in actionable[:3])
        return f'Importstatus: {run.get("status", "onbekend")} (timerresultaat: {result}).' + (f'\n{detail}' if detail else '\nGeen foutdetails teruggekregen; controleer de syncdienst.')
    if run.get('upcoming_events') == 0:
        return 'De broncontrole slaagde, maar de kalender bevat geen bevestigde aankomende 3SM-races.'
    return ''


PREVIEW_REMOTE = (
    'systemctl show 3sm-iracing-preview.timer -p SubState --value && '
    'systemctl show 3sm-iracing-preview.service -p Result --value && '
    'f=/var/www/3sm/downloads/iracing-endurance-preview.json; '
    'if test -s "$f"; then stat -c %Y "$f"; cat "$f"; else echo 0; fi'
)


def assess_preview(text, now):
    timer, result, stamp, *body = text.splitlines()
    if timer not in ('waiting', 'running'):
        return 'De PDF-timer draait niet.'
    if result != 'success':
        return 'PDF-import niet bijgewerkt; controleer de bron. Kaarten gebruiken de laatste beschikbare gegevens.'
    if not body or now.timestamp() - int(stamp) > 8 * 3600:
        return 'De PDF-feed ontbreekt of is ouder dan acht uur.'
    data = json.loads(''.join(body))
    if not isinstance(data, dict) or data.get('source') != 'https://members-assets.iracing.com/public/schedulepdf/SeasonSchedule.pdf':
        return 'De PDF-feed heeft een ongeldige bron.'
    rows = data.get('rows')
    if not isinstance(rows, list) or not rows or not all(isinstance(r, dict) for r in rows):
        return 'De PDF-feed bevat geen bruikbare rondes.'
    future = [r for r in rows if str(r.get('end', '')) >= now.date().isoformat()]
    if not future:
        return 'De PDF-feed bevat geen komende raceweken.'
    if any(not r.get('starts') for r in future):
        return 'Er ontbreken voorlopige tijden in de PDF-feed.'
    return ''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--report-only', action='store_true')
    args = parser.parse_args()
    try:
        data = run_remote('3sm-web', REMOTE)
        now = datetime.now(timezone.utc)
        lines = data.splitlines()
        if lines[:2] == ['waiting', 'exit-code'] and 'error code: 502' in data.rsplit('Starting ', 1)[-1]:
            issue = assess_failed_run(run_remote('3sm-docker', DB_REMOTE), now)
        else:
            issue = assess(data, now)
    except (subprocess.SubprocessError, ValueError):
        issue = 'De importstatus is niet bereikbaar of niet leesbaar.'
    try:
        preview = assess_preview(run_remote('3sm-web', PREVIEW_REMOTE), datetime.now(timezone.utc))
    except (subprocess.SubprocessError, ValueError, TypeError):
        preview = 'De PDF-controle is niet bereikbaar of niet leesbaar.'
    issue = '\n'.join(filter(None, (issue, preview)))
    if args.report_only:
        print(issue or 'Import gezond.')
        return
    state = Path.home() / '.hermes' / 'state' / 'iracing-endurance-watch.json'
    state.parent.mkdir(parents=True, exist_ok=True)
    try:
        previous = json.loads(state.read_text())
    except (OSError, ValueError):
        previous = {}
    stamp = int(time.time())
    if issue != previous.get('issue') or (issue and stamp - previous.get('sent_at', 0) >= 86400):
        tmp = state.with_suffix('.tmp')
        tmp.write_text(json.dumps({'issue': issue, 'sent_at': stamp}))
        tmp.replace(state)
        if issue:
            print('⚠️ **3SM Endurance-kalender**\n' + issue)
        elif previous.get('issue'):
            print('✅ **3SM Endurance-kalender:** de import is hersteld.')


if __name__ == '__main__':
    main()
