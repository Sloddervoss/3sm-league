#!/usr/bin/env python3
"""Write verified provisional race previews from the official iRacing schedule PDF."""
import argparse
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import re
import tempfile
import urllib.request

import pymupdf

SOURCE = 'https://members-assets.iracing.com/public/schedulepdf/SeasonSchedule.pdf'
SERIES = {
    'Production Endurance Challenge': 'production-endurance-challenge',
    'GT Endurance Series by Simucube': 'gt-endurance-series-by-simucube',
    'Global Endurance Tour': 'global-endurance-tour',
    'IMSA Endurance Series': 'imsa-endurance-series',
    'IMSA Michelin Pilot Challenge': 'imsa-michelin-pilot-challenge',
    'IMSA Sportscar Endurance Challenge': 'imsa-sportscar-endurance-challenge',
    'Nurburgring Endurance Championship': 'nurburgring-endurance-championship',
    'Creventic Endurance Series': 'creventic-endurance-series',
}
HEAD = re.compile(r'^([^\n]+?)\s+-\s+(20\d\d) Season[ \t]*(\d)?(?:[ \t]+-[^\n]+)?[ \t]*$', re.M)
ROUND = re.compile(r'^Week (\d+) \((\d{4}-\d{2}-\d{2})\)\s*\n(.*?)\n\(\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\n]*\)', re.M | re.S)


# Only accept unambiguous, reviewed GMT headers. The clock below the
# track describes simulated conditions, never the real start time.
TIMES = {
    'Races Friday at 19 GMT, Saturday at 7 GMT, Sunday at 18 GMT': [(4, 19), (5, 7), (6, 18)],
    'Races Saturdays 9 and 19 GMT and Sundays 17 GMT': [(5, 9), (5, 19), (6, 17)],
    'Races every other Saturday at 2, 7, 18 GMT and Sunday at 14 GMT': [(5, 2), (5, 7), (5, 18), (6, 14)],
    'Races every other Saturday at 7, 18 GMT and Sunday at 14 GMT': [(5, 7), (5, 18), (6, 14)],
}


def preview_starts(header, day):
    lines = [' '.join(line.split()) for line in header.splitlines() if 'GMT' in line]
    pattern = TIMES.get(lines[0]) if len(lines) == 1 else None
    if not pattern or day.weekday() != pattern[0][0]:
        return []
    midnight = datetime.combine(day, datetime.min.time(), timezone.utc)
    return [(midnight + timedelta(days=weekday-day.weekday(), hours=hour)).strftime('%Y-%m-%dT%H:%M:%SZ')
            for weekday, hour in pattern]


def parse(text):
    sections = list(HEAD.finditer(text)); rows = []; found = set()
    for i, header in enumerate(sections):
        name, year, quarter = header.groups()
        slug = SERIES.get(name.replace('Nürburgring', 'Nurburgring'))
        if not slug:
            continue
        body = text[header.end():sections[i+1].start() if i+1 < len(sections) else len(text)]
        if 'Team racing' not in body.split('Week 1 (', 1)[0]:
            continue
        rounds = list(ROUND.finditer(body))
        markers = re.findall(r'^Week \d+ \(\d{4}-\d{2}-\d{2}\)', body, re.M)
        if not rounds or len(rounds) != len(markers):
            raise ValueError(f'Onvolledig teamprogramma: {name}')
        for entry in rounds:
            week, day, track = entry.groups()
            day = date.fromisoformat(day)
            # Use the calendar week containing iRacing's published opening day, in the Tue–Mon schedule.
            start = day - timedelta(days=(day.weekday()-1) % 7)
            key = slug, start
            if key in found or int(year) not in (day.year, day.year+1):
                raise ValueError(f'Ongeldige of dubbele ronde: {name}, {day}')
            found.add(key)
            rows.append(dict(slug=slug, name=name, year=int(year), track=' '.join(track.split()), start=str(start), end=str(start+timedelta(days=6)),
                             starts=preview_starts(body[:rounds[0].start()], day)))
    return sorted(rows, key=lambda row: (row['start'], row['slug']))


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('output', type=Path)
    cli.add_argument('--pdf', type=Path, help='Known PDF for offline verification')
    cli.add_argument('--source', default=SOURCE, help='Attribution when using a verified copy with --pdf')
    args = cli.parse_args()
    if args.pdf:
        raw = args.pdf.read_bytes()
    else:
        if args.source != SOURCE:
            cli.error('Alternate sources require a reviewed local PDF')
        with urllib.request.urlopen(SOURCE, timeout=25) as response:
            raw = response.read(16_000_001)
    if not raw.startswith(b'%PDF-') or len(raw) > 16_000_000:
        raise ValueError('Geen geldig schedule-PDF binnen de groottebegrenzing')
    with pymupdf.open(stream=raw, filetype='pdf') as pdf:
        rows = parse('\n'.join(page.get_text() for page in pdf))
    today = str(datetime.now(timezone.utc).date())
    if not args.pdf:
        rows = [r for r in rows if r['end'] >= today]
    if not rows:
        raise SystemExit('Geen toekomstige teamraces in de gepubliceerde PDF; bestaande preview blijft bewaard.')
    if not args.pdf and args.output.exists():
        previous = json.loads(args.output.read_text())['rows']
        known = {(r['slug'], r['start']) for r in rows}
        if any(r['end'] >= today and (r['slug'], r['start']) not in known for r in previous):
            raise SystemExit('PDF mist eerder gepubliceerde raceweken; bestaande preview blijft bewaard.')
    payload = dict(source=args.source, rows=rows)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=args.output.parent, delete=False) as out:
        json.dump(payload, out, ensure_ascii=False, indent=2); out.write('\n'); tmp = Path(out.name)
    tmp.chmod(0o644)
    tmp.replace(args.output)
    if any(not r['starts'] for r in rows):
        raise SystemExit('Raceweken verwerkt; niet alle voorlopige GMT-tijden zijn herkenbaar.')
    print(f'{len(rows)} voorlopige rondes; {len({r["slug"] for r in rows})} teamseries')


if __name__ == '__main__':
    main()
