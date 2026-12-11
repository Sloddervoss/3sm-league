#!/usr/bin/env python3
"""Read-only monitor for the twice-daily 3SM iRacing catalog import."""
import argparse
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import time

REMOTE = (
    'systemctl show 3sm-iracing-endurance-sync.timer -p SubState --value && '
    'systemctl show 3sm-iracing-endurance-sync.service -p Result --value && '
    'journalctl -u 3sm-iracing-endurance-sync.service -n 40 --no-pager -o cat'
)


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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--report-only', action='store_true')
    args = parser.parse_args()
    try:
        data = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '3sm-web', REMOTE], capture_output=True, text=True, timeout=15, check=True).stdout
        issue = assess(data, datetime.now(timezone.utc))
    except (subprocess.SubprocessError, ValueError):
        issue = 'De importstatus op 3sm-web is niet bereikbaar of niet leesbaar.'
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
