#!/usr/bin/env python3
"""Read-only monitor for the twice-daily 3SM iRacing catalog import."""
import argparse
import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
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
    if not any(s.startswith('roster_pending:') for s in signals):
        signals.extend('roster_pending: ' + item for item in run.get('coverage',[]) if isinstance(item,str) and item.endswith(':roster_pending'))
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
    if not isinstance(data, dict) or data.get('source') not in ('https://members-assets.iracing.com/public/schedulepdf/SeasonSchedule.pdf', 'https://archive.org/download/2027s-1/2027s1.pdf'):
        return 'De PDF-feed heeft een ongeldige bron.'
    rows = data.get('rows')
    if not isinstance(rows, list) or not rows or not all(isinstance(r, dict) for r in rows):
        return 'De PDF-feed bevat geen bruikbare rondes.'
    future = [r for r in rows if str(r.get('end', '')) >= now.date().isoformat()]
    if not future:
        return 'De PDF-feed bevat geen komende raceweken.'
    if any(not r.get('starts') for r in future):
        return 'Er ontbreken voorlopige tijden in de PDF-feed.'
    if data.get('fallback'):
        return 'PDF-reserve actief: gecontroleerd schema 2027 S1. Primaire PDF nog niet bruikbaar.'
    return ''


def drafts(rows, year):
    # Review queue only. Never copy a date, driver, slot or authorization to another year.
    candidates = {}
    for slug, title, edition, month in sorted(rows, key=lambda x:x[2]):
        if edition < year and 1 <= month <= 12:
            candidates[slug] = dict(slug=slug, title=title, month=month, basis=edition, target=year, status='review')
    for slug, _, edition, _ in rows:
        if edition == year:
            candidates.pop(slug, None)
    return sorted(candidates.values(), key=lambda r:(r['month'],r['slug']))


# Independent read-back: check actual upcoming rows rather than trusting handler counters.
HEALTH_SQL = """begin read only; set local statement_timeout='5s';
with live as (
 select e.id,e.team_event,e.last_seen_at,e.iracing_season_id,e.source_key,
 (cardinality(e.local_car_ids)=0 or cardinality(e.local_class_ids)=0 or jsonb_array_length(e.cars)<>cardinality(e.local_car_ids)) as pending,
 count(s.id) as starts
 from public.endurance_iracing_events e left join public.endurance_iracing_event_slots s
 on s.catalog_event_id=e.id and s.active and s.session_start_at>now()
 where e.active and e.availability_status='exact_slots' and e.event_end_date>=current_date
 group by e.id
)
select json_build_object('events',count(*) filter(where starts>0),'slots',coalesce(sum(starts),0),
 'annual',(select json_agg(json_build_array(slug,track,season_year,extract(month from expected_month)::int)) from public.endurance_interest_rounds where expected_month is not null),
 'missing_series',(select json_agg(distinct iracing_season_id) from live where starts>0 and iracing_season_id is not null and source_key like '%:season%:week%' and not exists(select from public.endurance_iracing_sync_runs r where r.finished_at is not null and live.last_seen_at between r.started_at and r.finished_at and r.id=(select id from public.endurance_iracing_sync_runs where finished_at is not null order by started_at desc limit 1))),
 'rosters',(select json_object_agg(iracing_season_id,n) from (select iracing_season_id,count(*) n from live where starts>0 and pending and iracing_season_id is not null group by 1) g),
 'problems',(select json_agg(source_key) from (select source_key from live where (starts=0 and exists(select from public.endurance_iracing_events e where e.id=live.id and e.event_start_date>current_date)) or exists(select from public.endurance_iracing_event_slots s where s.catalog_event_id=live.id and s.active and s.session_start_at>now() and coalesce(s.session_duration_minutes,s.race_duration_minutes,0)<=0) limit 8) x),
 'changed',(select json_agg(round_key) from (select r.round_key from public.endurance_interest_rounds r join public.endurance_round_links l using(round_key) where r.expected_month is null and l.event_id is not null and (array(select t from unnest(r.starts) t where t>now() order by t) is distinct from array(select t from unnest(l.times) t where t>now() order by t)) limit 8) x),
 'stale',count(*) filter(where starts>0 and last_seen_at<now()-interval '16 hours'),
 'solo',count(*) filter(where starts>0 and not team_event),
 'duplicates',(select count(*) from (select e.iracing_series_id,s.session_start_at from public.endurance_iracing_events e
 join public.endurance_iracing_event_slots s on e.id=s.catalog_event_id and s.active
 where e.active and e.iracing_series_id is not null and s.session_start_at>now() group by 1,2 having count(*)>1) d),
 'unlinked',(select count(*) from public.endurance_interest_rounds r where expected_month is null and now()<any(r.starts)
 and r.week_start<=current_date+14 and not exists(select from public.endurance_round_links l where l.round_key=r.round_key and event_id is not null)
 and not exists(select from public.endurance_iracing_events e where not e.active and starts_with(e.source_key,'iracing:'||r.season_year||':'||r.slug||':') and e.event_start_date between r.week_start and r.week_start+6))) from live; rollback;"""


def audit_catalog(report_only=True):
    out = run_remote('3sm-docker', 'docker exec supabase-db psql -XAtq -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c ' + shlex.quote(HEALTH_SQL))
    info = json.loads(out.strip())
    now = datetime.now(ZoneInfo('Europe/Amsterdam'))
    rows = info.pop('annual') or []
    year = now.year + 1
    if not drafts(rows,year):
        year += 1
    queue = drafts(rows,year)
    if not report_only and queue:
        path = Path.home()/'.hermes'/'state'/f'endurance-review-{year}.json'
        path.parent.mkdir(parents=True,exist_ok=True)
        tmp = path.with_suffix('.tmp')
        tmp.write_text(json.dumps(queue,ensure_ascii=False,indent=2))
        tmp.replace(path)
    if not rows or (year==now.year+1 and now.month>=10 and queue):
        info['review_required'] = year
    if info.get('review_required') or info['missing_series'] or info['rosters'] or info['problems'] or info['changed'] or not info['events'] or not info['slots'] or any(info[k] for k in ('stale', 'solo', 'duplicates', 'unlinked')):
        return 'Controle officiële catalogus: ' + json.dumps(info, sort_keys=True)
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
    try:
        audit = audit_catalog(args.report_only)
    except (subprocess.SubprocessError, ValueError, KeyError, TypeError, OSError):
        audit = 'Databasecontrole van races en startmomenten mislukt.'
    issue = '\n'.join(filter(None, (issue, audit, preview)))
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