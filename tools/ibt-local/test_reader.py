"""Synthetic v2 disks only."""
import struct
import unittest

from ibt_reader import read_disk


FIELDS = [
    (b'SessionUniqueID', 2, b'', 11), (b'SessionNum', 2, b'', 2),
    (b'SessionTick', 2, b'', 77), (b'SessionTime', 5, b's', 1.25),
    (b'LapCompleted', 2, b'', -1), (b'LapDistPct', 4, b'%', .75),
    (b'PlayerCarIdx', 2, b'', 0), (b'Ignored', 4, b'', float('nan')),
]
for i, corner in enumerate((b'LF', b'RF', b'LR', b'RR')):
    FIELDS.append((corner + b'pressure', 4, b'kPa', 160 + i))
    for j, zone in enumerate((b'L', b'M', b'R')):
        FIELDS.append((corner + b'temp' + zone, 4, b'C', 50 + 3*i + j))


def disk(fields=FIELDS, count=2):
    directory = bytearray()
    record = bytearray()
    for name, kind, unit, value in fields:
        directory[:0] = struct.pack('<iii4x32s64x32s', kind, len(record), 1, name, unit)
        record.extend(struct.pack({2: '<i', 4: '<f', 5: '<d'}[kind], value))
    header = bytearray(144)
    info = b'\xff\xfe\0'
    struct.pack_into('<10i', header, 0, 2, 1, 60, 0, len(info), 144 + len(directory),
                     len(fields), 144, 1, len(record))
    struct.pack_into('<ii', header, 48, 999, 144 + len(directory) + len(info))
    struct.pack_into('<ddii', header, 120, 1.25, 1.25 + (count-1)/60, 0, count)
    return bytes(header + directory + info + record * count)


def change(data, offset, value, fmt='i'):
    result = bytearray(data)
    struct.pack_into('<' + fmt, result, offset, value)
    return bytes(result)


class DiskTests(unittest.TestCase):
    def reject(self, data):
        with self.assertRaises(ValueError):
            list(read_disk(data))

    def test_direct_scalars_and_corner_order(self):
        rows = read_disk(change(disk(), -100 + 8, 78))
        self.assertIs(iter(rows), rows)
        wheels = ((160, 50, 51, 52), (161, 53, 54, 55),
                  (162, 56, 57, 58), (163, 59, 60, 61))
        self.assertEqual(list(rows), [(11, 2, tick, 1.25, -1, .75, 0, wheels)
                                      for tick in (77, 78)])

    def test_incomplete_corner_never_substituted(self):
        data = disk(FIELDS[:-1] + [(b'RRtempCR', 4, b'C', 99)])
        self.assertEqual(next(read_disk(data))[-1][2:], ((162, 56, 57, 58), None))

    def test_required_anchors(self):
        for i in range(7):
            with self.subTest(field=i):
                self.reject(disk(FIELDS[:i] + FIELDS[i+1:]))

    def test_envelope_and_section_bounds(self):
        data = disk()
        for sample in (b'', data[:143], data[:-1], data + b'!', bytearray(data)):
            self.reject(sample)
        for offset, value in [(0, 1), (8, 30), (16, -1), (16, 4), (20, 143),
                              (20, 144), (24, 0), (24, 2**31-1), (28, 143),
                              (28, 145), (32, 3), (36, 0), (52, -1), (52, 144),
                              (140, 0), (140, 1), (140, 3)]:
            with self.subTest(offset=offset, value=value):
                self.reject(change(data, offset, value))
        self.reject(change(data, 120, float('nan'), 'd'))
        self.reject(change(data, 128, 1., 'd'))

    def test_limits_with_consistent_lengths(self):
        self.assertEqual(sum(1 for _ in read_disk(disk(count=60000))), 60000)
        self.reject(disk(count=60001))
        data = disk(count=1)
        for size in (32*1024*1024, 32*1024*1024 + 1):
            padded = change(data, 36, 100 + size - len(data)).ljust(size, b'\0')
            if size == 32*1024*1024:
                self.assertEqual(len(list(read_disk(padded))), 1)
            else:
                self.reject(padded)

    def test_descriptor_bounds_aliases_and_units(self):
        data = disk()
        ignored = 144 + 16*144
        for offset, value in [(144, 2), (148, -1), (148, 97), (148, 95),
                              (152, 2), (156, 1), (ignored, -1), (ignored, 6),
                              (ignored+4, 0), (ignored+8, 2), (ignored+8, 0)]:
            with self.subTest(offset=offset, value=value):
                self.reject(change(data, offset, value))
        for offset, value in [(160, b'LFpressure'), (160, b'a'*32), (160, b''),
                              (256, b'F'), (256+3*144, b'psi'), (256+18*144, b'm')]:
            self.reject(change(data, offset, value, '32s'))

    def test_invalid_last_record(self):
        for offset, value, fmt in [(12, float('inf'), 'd'), (24, float('nan'), 'f'),
                                   (24, 1.1, 'f'), (36, float('-inf'), 'f'),
                                   (96, float('nan'), 'f')]:
            self.reject(change(disk(), offset-100, value, fmt))


if __name__ == '__main__':
    unittest.main()
