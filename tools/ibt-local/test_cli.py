import itertools
import subprocess
import sys
import unittest
from pathlib import Path


RUN = [sys.executable, '-IB', str(Path(__file__).with_name('run.py'))]
FLAGS = ['--consent-local', '--closed', '--replay']


class CliTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == 'linux', 'closed POSIX descriptor')
    def test_closed_stdin(self):
        for args in ([], FLAGS):
            p = subprocess.run(['sh', '-c', 'exec "$@" <&-', 'sh', *RUN, *args],
                               capture_output=True, timeout=5)
            self.assertEqual((p.returncode, p.stdout, p.stderr), (2, b'', b'replay refused\n'))

    def test_denial_does_not_read_or_echo_input(self):
        # Keep the writer open with no bytes. Even a one-byte read would block.
        for args in [*itertools.combinations(FLAGS, 2), (),
                     FLAGS + ['private.ibt'], FLAGS + FLAGS, ['--help']]:
            with self.subTest(args=args), subprocess.Popen(
                [*RUN, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            ) as child:
                try:
                    self.assertEqual(child.wait(timeout=5), 2)
                    assert child.stdout is not None and child.stderr is not None
                    self.assertEqual(child.stdout.read(), b'')
                    self.assertEqual(child.stderr.read(), b'replay refused\n')
                finally:
                    if child.poll() is None:
                        child.kill()

    def test_closed_lap_only(self):
        import json
        import struct
        from test_reader import disk

        raw = bytearray(disk(count=62))
        start, = struct.unpack_from('<i', raw, 52)
        stride, = struct.unpack_from('<i', raw, 36)
        anchors = []
        for i in range(62):
            t, lap, pct = 1.25 + i / 60, (i - 1) // 60, (i - 1) % 60 / 60
            struct.pack_into('<idif', raw, start + stride * i + 8, 77 + i, t, lap, pct)
            if i in (1, 31, 61):
                anchors.append([11, 2, 77 + i, t, lap, pct, 0])

        def run():
            body = json.dumps(anchors).encode() + b'\n' + raw
            return subprocess.run([*RUN, *FLAGS], input=body, capture_output=True, timeout=5)

        p = run()
        self.assertEqual((p.returncode, p.stderr), (0, b''))
        summary = json.loads(p.stdout)
        self.assertEqual(set(summary), {'samples', 'durationSeconds', 'wheels'})
        self.assertEqual(summary['samples'], 60)
        self.assertAlmostEqual(summary['durationSeconds'], 1)
        self.assertAlmostEqual(summary['wheels']['LF']['pressureKPa'], 160)
        self.assertEqual(summary['wheels']['RR']['peakC'], [59, 60, 61])
        original = raw[:]
        for frozen in (False, True):
            for i in range(10, 31):
                struct.pack_into('<f', raw, start + stride * i + 24, .49 + (i - 10) * .0004)
            if frozen:
                for i in (9, 10, 11):
                    struct.pack_into('<d', raw, start + stride * i + 12, 1.25 + 10 / 60)
            p = run()
            self.assertEqual((p.returncode, p.stdout, p.stderr), (2, b'', b'replay refused\n'))
        raw[:] = original
        anchors[1][2] += 1
        p = run()
        self.assertEqual((p.returncode, p.stdout, p.stderr), (2, b'', b'replay refused\n'))

    def test_bad_envelope_has_no_output_or_detail(self):
        for body in (b'', b'private.ibt\n', b'[]\n', b'\xff\n', b'[' * 3000,
                     b'[[1,2,3,4,5,0,1],' * 3, b'[[false,1,1,1,1,1,1]]\n'):
            p = subprocess.run([*RUN, *FLAGS], input=body, capture_output=True, timeout=5)
            self.assertEqual((p.returncode, p.stdout, p.stderr), (2, b'', b'replay refused\n'))


if __name__ == '__main__':
    unittest.main()
