"""Bounded reader for closed v2 disk recordings. No file or session-text access."""
from collections.abc import Iterator
from math import isfinite
from struct import Struct, unpack_from


_HEADER_SIZE = 144  # 112-byte header plus 32-byte disk subheader
_DESCRIPTOR = Struct('<iiiB3x32s64x32s')
_TYPES = tuple(Struct('<' + code) for code in 'c?iIfd')
_ANCHORS = {
    b'SessionUniqueID': (2, b''), b'SessionNum': (2, b''), b'SessionTick': (2, b''),
    b'SessionTime': (5, b's'), b'LapCompleted': (2, b''), b'LapDistPct': (4, b'%'),
    b'PlayerCarIdx': (2, b''),
}
_WHEELS = tuple(tuple(corner + field for field in (b'pressure', b'tempL', b'tempM', b'tempR'))
                for corner in (b'LF', b'RF', b'LR', b'RR'))
_SCHEMA = _ANCHORS | {name: (4, b'kPa' if name.endswith(b'pressure') else b'C')
                      for wheel in _WHEELS for name in wheel}


def _layout(data):
    if type(data) is not bytes or not _HEADER_SIZE <= len(data) <= 32 * 1024**2:
        raise ValueError
    version, _, hz, _, length, info, count, table, buffers, stride = unpack_from('<10i', data)
    start, = unpack_from('<i', data, 52)
    first, last, _, records = unpack_from('<ddii', data, 120)
    if (version, hz, buffers) != (2, 60, 1) or not 1 <= records <= 60_000:
        raise ValueError
    if not (isfinite(first) and isfinite(last) and first <= last):
        raise ValueError
    if stride <= 0 or start + records * stride != len(data):
        raise ValueError
    if not 1 <= count <= 1024 or length < 0:
        raise ValueError
    end = table + count * _DESCRIPTOR.size
    if not _HEADER_SIZE <= table < end <= start:
        raise ValueError
    if length or info:
        if not _HEADER_SIZE <= info <= info + length <= start:
            raise ValueError
        if info < end and info + length > table:
            raise ValueError
    return start, stride, table, end


def _columns(data, stride, table, end):
    seen = set()
    spans = []
    columns = {}
    for pos in range(table, end, _DESCRIPTOR.size):
        kind, offset, count, timed, label, raw_unit = _DESCRIPTOR.unpack_from(data, pos)
        name, nul, _ = label.partition(b'\0')
        if not nul or not name or not name.isascii() or name in seen:
            raise ValueError
        seen.add(name)
        if not 0 <= kind < len(_TYPES) or count <= 0:
            raise ValueError
        stop = offset + count * _TYPES[kind].size
        if not 0 <= offset < stop <= stride:
            raise ValueError
        spans.append((offset, stop))
        if name in _SCHEMA:
            unit = raw_unit.partition(b'\0')[0]
            if count != 1 or timed or (kind, unit) != _SCHEMA[name]:
                raise ValueError
            columns[name] = (_TYPES[kind].unpack_from, offset)

    # Include ignored arrays in the overlap check, but never read their values.
    previous = 0
    for offset, stop in sorted(spans):
        if offset < previous:
            raise ValueError
        previous = stop
    if not _ANCHORS.keys() <= columns.keys():
        raise ValueError
    return columns


def read_disk(data: bytes) -> Iterator[tuple]:
    """Yield direct anchors and LF/RF/LR/RR tuples; exhaust to validate every row."""
    start, stride, table, end = _layout(data)
    columns = _columns(data, stride, table, end)
    anchors = tuple(columns[name] for name in _ANCHORS)
    wheels = tuple(tuple(columns[name] for name in wheel if name in columns)
                   for wheel in _WHEELS)
    for base in range(start, len(data), stride):
        row = tuple(read(data, base + offset)[0] for read, offset in anchors)
        if not isfinite(row[3]) or not 0 <= row[5] <= 1:
            raise ValueError
        corners = []
        for wheel in wheels:
            values = tuple(read(data, base + offset)[0] for read, offset in wheel)
            if not all(map(isfinite, values)):
                raise ValueError
            corners.append(values if len(values) == 4 else None)
        yield (*row, tuple(corners))
