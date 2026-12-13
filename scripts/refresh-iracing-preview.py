#!/usr/bin/env python3
"""Write verified provisional race previews from the official iRacing schedule PDF."""
import argparse
import hashlib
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
        # Car names are informational only, never activation data.
        prefix = body.split('Week 1 (', 1)[0].strip()
        names = re.split(r'(?m)^(?:Rookie|Class [A-D]|Pro/WC) \(', prefix)[0]
        cars = [' '.join(x.split()) for x in names.split(',')] if names != prefix else []
        if not all(1 <= len(x) <= 90 and 'GMT' not in x for x in cars) or len(set(cars)) != len(cars):
            cars = []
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
            rows.append(dict(cars=cars, slug=slug, name=name, year=int(year), track=' '.join(track.split()), start=str(start), end=str(start+timedelta(days=6)),
                             starts=preview_starts(body[:rounds[0].start()], day)))
    return sorted(rows, key=lambda row: (row['start'], row['slug']))


def verified(rows, previous, today):
    future = [r for r in rows if r['end'] >= today]
    if not future or any(not r['starts'] for r in future):
        return False
    known = {(r['slug'], r['start']): r for r in future}
    for old in previous:
        if old['end'] < today:
            continue
        new = known.get((old['slug'], old['start']))
        if not new or any(old[k] != new[k] for k in ('track','year','starts')) or (old.get('cars') and not new.get('cars')):
            return False
    return True


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('output', type=Path)
    cli.add_argument('--pdf', type=Path, help='Known PDF for offline verification')
    cli.add_argument('--source', default=SOURCE, help='Attribution when using a verified copy with --pdf')
    args = cli.parse_args()
    today = str(datetime.now(timezone.utc).date())
    previous = json.loads(args.output.read_text())['rows'] if args.output.exists() else []
    def extract(raw):
        if not raw.startswith(b'%PDF-') or len(raw)>16_000_000:
            raise ValueError('Invalid PDF')
        with pymupdf.open(stream=raw,filetype='pdf') as pdf:
            return parse('\n'.join(page.get_text() for page in pdf))
    source = args.source
    fallback = False
    if args.pdf:
        rows = extract(args.pdf.read_bytes())
        if not rows or any(not r['starts'] for r in rows):
            raise SystemExit('Incomplete PDF')
    else:
        if source != SOURCE:
            cli.error('Alternate sources require a reviewed local PDF')
        try:
            with urllib.request.urlopen(SOURCE, timeout=25) as response:
                rows = extract(response.read(16_000_001))
            if not verified(rows,previous,today):
                raise ValueError('Incomplete primary schedule')
        except (OSError,ValueError,RuntimeError) as error:
            print('Primary PDF rejected:',type(error).__name__)
            if args.output.exists() and json.loads(args.output.read_text())['source']==SOURCE:
                raise SystemExit('Keeping previous official PDF')
            raw = Path(__file__).with_name('reviewed-2027s1.pdf').read_bytes()
            if hashlib.sha256(raw).hexdigest()!='e61b92786726680c249900a3de084dad1c2d44f1feac76412d5bbe16533fd18f':
                raise SystemExit('Invalid backup hash')
            source = 'https://archive.org/download/2027s-1/2027s1.pdf'
            fallback = True
            rows = extract(raw)
            if not verified(rows,previous,today):
                raise SystemExit('No current verified backup')
        rows = [r for r in rows if r['end'] >= today]
    payload = dict(source=source, rows=rows, fallback=fallback)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=args.output.parent, delete=False) as out:
        json.dump(payload, out, ensure_ascii=False, indent=2); out.write('\n'); tmp = Path(out.name)
    tmp.chmod(0o644)
    tmp.replace(args.output)
    if any(not r['starts'] for r in rows):
        raise SystemExit('Raceweken verwerkt; niet alle voorlopige GMT-tijden zijn herkenbaar.')
    print(f'{len(rows)} voorlopige rondes; {len({r["slug"] for r in rows})} teamseries')


if __name__ == '__main__':
    main()