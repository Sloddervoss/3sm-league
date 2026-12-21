"""One-pass technical replay comparison. No driver attribution."""

from math import isfinite

_CORNERS = ('LF', 'RF', 'LR', 'RR')
_PERIOD = 1 / 60
# Replay quality ceiling, not a physical speed estimate. Allow float32 rounding.
_MAX_STEP = .02 + 1e-7
_CLOCK_EPS = 1e-8  # floating-point noise in elapsed seconds


def _finite(x):
    return (type(x) is float and isfinite(x)) or (type(x) is int and abs(x) < 2**53)


def _check_key(fields):
    uid, num, tick, time, lap, pct, player = fields
    if not all(type(x) is int and 0 <= x < 2**31 for x in (uid, num, tick, player)):
        raise ValueError
    # The first crossing in a recording can advance from -1 to 0.
    if not uid or type(lap) is not int or not -1 <= lap < 2**31:
        raise ValueError
    if not _finite(time) or time < 0 or not _finite(pct) or not 0 <= pct <= 1:
        raise ValueError


def _anchors(anchors):
    if type(anchors) is not list or len(anchors) != 3:
        raise ValueError
    for key in anchors:
        if type(key) is not list or len(key) != 7:
            raise ValueError
        _check_key(key)
    start, middle, end = anchors
    if not (start[2] < middle[2] < end[2] and .4 <= middle[5] <= .6):
        raise ValueError
    if not start[3] <= middle[3] <= end[3]:
        raise ValueError
    return {key[2]: key for key in anchors}


def _check_match(row, key):
    # Compare against inclusive endpoints, without a relative tolerance.
    if any(row[i] != key[i] for i in (0, 1, 2, 4, 6)):
        raise ValueError
    if not row[3] - .001 <= key[3] <= row[3] + .001:
        raise ValueError
    if not row[5] - 1e-6 <= key[5] <= row[5] + 1e-6:
        raise ValueError


def _reading(value):
    if not _finite(value):
        raise ValueError
    return float(value)


def _accumulate(totals, wheels, dt):
    if type(wheels) is not tuple or len(wheels) != 4:
        raise ValueError
    for name, wheel in zip(_CORNERS, wheels):
        if wheel is None:
            totals.pop(name, None)
            continue
        if type(wheel) is not tuple or len(wheel) != 4:
            raise ValueError
        pressure, *zones = map(_reading, wheel)
        if name in totals:
            total, peaks = totals[name]
            totals[name] = (
                total + pressure * dt,
                list(map(max, peaks, zones)),
            )


def summarize(rows, anchors):
    """Integrate left samples between consecutive confirmed lap crossings."""
    pending = _anchors(anchors)
    first, middle, last = pending
    totals = {name: (0.0, [float('-inf')] * 3) for name in _CORNERS}
    previous = None
    start_time = end_time = None
    try:
        stream = iter(rows)
    except TypeError:
        raise ValueError from None

    # Consume through EOF: a replayed tick after the lap invalidates uniqueness.
    for row in stream:
        if type(row) is not tuple or len(row) != 8:
            raise ValueError
        _check_key(row[:7])
        uid, num, tick, time, lap, pct, player, _ = row
        if previous is not None:
            if (uid, num, player) != (previous[0], previous[1], previous[6]):
                raise ValueError
            dt = time - previous[3]
            if tick != previous[2] + 1 or not 0 <= dt <= 2 * _PERIOD + _CLOCK_EPS:
                raise ValueError

        if tick in pending:
            _check_match(row, pending.pop(tick))
        if tick == middle and not .4 <= pct <= .6:
            raise ValueError
        if tick == first or tick == last:
            if previous is None or not (previous[5] > .9 and pct < .1 and lap == previous[4] + 1):
                raise ValueError
            if 1 - previous[5] + pct > _MAX_STEP:
                raise ValueError
            if tick == first:
                start_time = time
            else:
                end_time = time
        if first < tick <= last:
            if previous is None or start_time is None:
                raise ValueError
            if tick < last and (lap != previous[4] or not 0 <= pct - previous[5] <= _MAX_STEP):
                raise ValueError
            # A repeated clock or a double step must not mask sustained drift.
            if abs(time - start_time - (tick - first) * _PERIOD) > _PERIOD + _CLOCK_EPS:
                raise ValueError
            _accumulate(totals, previous[7], time - previous[3])
        previous = row

    if pending or start_time is None or end_time is None or not totals:
        raise ValueError
    duration = float(end_time - start_time)
    if duration <= 0:
        raise ValueError
    wheels = {}
    for name, (total, peaks) in totals.items():
        pressure = total / duration
        if not isfinite(pressure):
            raise ValueError
        wheels[name] = {'pressureKPa': pressure, 'peakC': peaks}
    return {'samples': last - first, 'durationSeconds': duration, 'wheels': wheels}
