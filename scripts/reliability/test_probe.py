import io
import json
import subprocess
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from unittest.mock import patch

if __package__:
    from . import probe
else:
    import probe


METRIC = b'cloudflared_tunnel_ha_connections '


def manifest(**changes):
    filename = '3SM.EnduranceConnector-1.2.3.4.dll'
    data = dict(name='3SM Endurance Connector', version='1.2.3.4', fileName=filename,
                dllUrl='https://3stripemotorsport.cc/downloads/' + filename,
                sha256='a' * 64, byteLength=123, signature='a' * 512,
                checkedAt=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'))
    return json.dumps({**data, **changes}).encode()


def reply(body=None, status=200, code=0, headers=b'CF-Cache-Status: DYNAMIC'):
    raw = (f'HTTP/2 {status}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n'.encode()
           + headers + b'\r\n\r\n' + (manifest() if body is None else body)
           + f'\n{status:03d} 0.002000 0.009000 0.035000 0.042500'.encode())
    return subprocess.CompletedProcess([], code, raw)


class ProbeTests(unittest.TestCase):
    def test_cli_and_curl_policy(self):
        def respond(args, **kwargs):
            if args[-1] == 'http://127.0.0.1:20241/metrics':
                return reply(METRIC + b'4\n')
            return reply(headers=b'' if '--cacert' in args else b'cf-cache-status: DYNAMIC')

        out = io.StringIO()
        with patch.object(subprocess, 'run', side_effect=respond) as curl, redirect_stdout(out):
            probe.main()
        self.assertEqual(len(out.getvalue().splitlines()), 1)
        sample = json.loads(out.getvalue())
        self.assertEqual(set(sample), {'at', 'lan', 'public', 'tunnel'})
        self.assertEqual(datetime.fromisoformat(sample['at'].replace('Z', '+00:00')).tzinfo, timezone.utc)
        self.assertEqual(sample['tunnel'], 4)
        for name in ('lan', 'public'):
            self.assertEqual(sample[name], dict(ok=True, error=None, status=200, ms=42.5,
                                                dnsMs=None if name == 'lan' else 2, tlsMs=26))
        self.assertEqual(curl.call_count, 3)
        for call in curl.call_args_list:
            args = call.args[0]
            self.assertEqual(args[:2], ['curl', '-q'])
            self.assertNotIn('-k', args)
            self.assertNotIn('--insecure', args)
            self.assertIn('--connect-timeout', args)
            self.assertLess(float(args[args.index('--max-time') + 1]), call.kwargs['timeout'])
            self.assertLess(call.kwargs['timeout'], 10)
            if args[-1].startswith('https:'):
                self.assertIn('Cache-Control: no-cache, no-store', args)
                base = '192.168.50.23:9443' if '--cacert' in args else 'api.3stripemotorsport.cc'
                self.assertTrue(args[-1].startswith('https://' + base + '/functions/v1/simhub-version?'))
                if '--cacert' in args:
                    self.assertEqual(args[args.index('--cacert') + 1], '/etc/3sm-bot-api/server.crt')

    def test_invalid_or_stale_manifest(self):
        for body in (b'private-error', b'[]', b'\xff', b'{"version":"1.2.3.4"}',
                     manifest(version=None), manifest(sha256='x'), manifest(byteLength=True),
                     manifest(checkedAt='2020-01-01T00:00:00Z'), manifest(checkedAt=None),
                     manifest(checkedAt='2099-01-01T00:00:00Z'), manifest(dllUrl='elsewhere')):
            with patch.object(subprocess, 'run', return_value=reply(body)):
                check = probe.check()
                self.assertFalse(check['ok'])
                self.assertEqual(check['error'], 'body')
                self.assertNotIn('private-error', str(check))

    def test_cache(self):
        for headers in (b'', b'CF-Cache-Status: HIT', b'cf-cache-status: stale',
                        b'CF-Cache-Status: DYNAMIC\r\nAge: 0'):
            with patch.object(subprocess, 'run', return_value=reply(headers=headers)):
                self.assertFalse(probe.check()['ok'])
        with patch.object(subprocess, 'run', return_value=reply()) as curl:
            probe.check()
            probe.check()
            self.assertNotEqual(*(c.args[0][-1] for c in curl.call_args_list))

    def test_transport_and_http(self):
        for code, error in [(6, 'dns'), (7, 'connect'), (28, 'timeout'), (35, 'tls'),
                            (60, 'tls'), (77, 'tls'), (99, 'unknown')]:
            with patch.object(subprocess, 'run', return_value=reply(code=code, status=0)):
                check = probe.check()
                self.assertEqual(check['error'], error)
                self.assertIsNone(check['status'])
        for status in (301, 404, 502):
            with patch.object(subprocess, 'run', return_value=reply(b'bad', status)):
                check = probe.check()
                self.assertEqual((check['status'], check['error']), (status, 'http'))

    def test_process_failure(self):
        for exc, error in [(subprocess.TimeoutExpired('curl', 7), 'timeout'), (OSError(), 'unknown')]:
            with patch.object(subprocess, 'run', side_effect=exc):
                self.assertEqual(probe.check()['error'], error)
                self.assertIsNone(probe.tunnel())

    def test_metric_zero_is_not_missing(self):
        for body, expected in [(METRIC + b'0', 0), (b'# HELP other\n' + METRIC + b'3\n', 3),
                               (b'other 4', None), (METRIC + b'NaN', None), (METRIC + b'-1', None),
                               (METRIC + b'1.5', None), (METRIC + b'1\n' + METRIC + b'2', None)]:
            with patch.object(subprocess, 'run', return_value=reply(body)):
                self.assertEqual(probe.tunnel(), expected)
        with patch.object(subprocess, 'run', return_value=reply(METRIC + b'4', 503)):
            self.assertIsNone(probe.tunnel())


if __name__ == '__main__':
    unittest.main()
