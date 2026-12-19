from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import worktree_retention as audit


class Retention(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp())
        self.repo = self.base / 'main'
        self.tree = self.base / 'old tree'
        subprocess.run(['git', 'init', '-q', '-b', 'main', self.repo], check=True)
        (self.repo / '.gitignore').write_text('.env\ndist/\nnode_modules\nbot/streamers.json\n')
        self.git('add', '.gitignore')
        self.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                 'commit', '-qm', 'base')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.git('worktree', 'add', '-q', '-b', 'old', self.tree)

    def git(self, *args):
        subprocess.run(['git', '-C', self.repo, *args], check=True)

    def check_tree(self, **kw):
        return audit.inspect_tree(self.tree, audit.inventory(self.repo)[self.tree],
                                  False, float('inf'), **kw)

    def test_clean_and_locked(self):
        self.assertEqual(self.check_tree(), [])
        self.git('worktree', 'lock', self.tree)
        self.assertIn('locked', self.check_tree())

    def test_untracked_and_ignored(self):
        (self.tree / 'bot').mkdir()
        (self.tree / 'bot/streamers.json').touch()
        self.assertIn('local-data', self.check_tree())
        (self.tree / 'new').touch()
        self.assertIn('changes', self.check_tree())

    def test_dist_and_config_are_not_disposable(self):
        (self.tree / 'dist').mkdir()
        (self.tree / 'dist/private').touch()
        (self.tree / '.env').touch()
        self.assertIn('local-data', self.check_tree())

    def test_skip_worktree(self):
        subprocess.run(['git', '-C', self.tree, 'update-index', '--skip-worktree', '.gitignore'], check=True)
        self.assertIn('hidden-index', self.check_tree())

    def test_component_chain_with_relative_parent(self):
        provider = self.base / 'old'
        provider.mkdir()
        (provider / 'lib').mkdir()
        (provider / 'lib/pkg').mkdir()
        (self.tree / 'via').symlink_to('../old/lib')
        link = self.repo / 'node_modules'
        link.symlink_to('../old tree/via/pkg')
        self.assertEqual(audit.trace(link, {self.repo, self.tree, provider}),
                         [self.repo, self.tree, provider])

    def test_cycle_and_dangling(self):
        for dest in ('loop', 'missing'):
            link = self.repo / ('loop' if dest == 'loop' else 'broken')
            link.symlink_to(dest)
            with self.assertRaises(OSError):
                audit.trace(link, {self.repo})

    def test_release_identity(self):
        sha = 'abcd1234' + '0' * 32
        self.assertTrue(audit.release(Path('/opt/3sm-release-abcd1234'), sha))
        for name in ('abcd1235', 'abcd1234-old', 'backups', 'abcd12340'):
            self.assertFalse(audit.release(Path('/opt/3sm-release-' + name), sha))

    def test_report_protects_provider_and_fails_closed(self):
        with patch.object(audit, 'processes', return_value=set()), patch.object(audit.time, 'time', return_value=10**11):
            def run():
                return audit.report(self.repo, self.base, None, [])

            self.assertEqual(run()['review'], [str(self.tree)])
            (self.repo / 'nested').mkdir()
            (self.repo / 'nested/ref').symlink_to(self.tree / '.gitignore')
            self.assertEqual(run()['review'], [])
            self.assertIn('provider', run()['trees'][1]['hold'])
            (self.repo / 'bad').symlink_to('absent')
            self.assertIn('unresolved-link', run()['errors'])

    def test_cli_no_apply_and_current_checkout_reserved(self):
        import json
        import sys
        command = [sys.executable, '-B', Path(audit.__file__).absolute(), '--local-root', self.base]
        result = subprocess.run(command, cwd=self.tree, capture_output=True)
        output = json.loads(result.stdout)
        self.assertIn(output['errors'], ([], ['process-visibility']))
        self.assertEqual(result.returncode, 2 if output['errors'] else 0)
        self.assertTrue(output['dry_run'])
        self.assertIn('reserved', output['trees'][1]['hold'])
        self.assertEqual(output['review'], [])
        self.assertEqual(subprocess.run(command + ['--apply'], cwd=self.tree, capture_output=True).returncode, 2)
        self.assertTrue((self.tree / '.git').exists())

    def test_legacy_git_ambiguous_path(self):
        unsupported = subprocess.CalledProcessError(129, 'git')
        with patch.object(audit, 'git', side_effect=[unsupported, b'worktree /opt/3sm xxx\n\n']):
            with self.assertRaises(ValueError):
                audit.inventory(audit.WEB)

    def test_missing_rollback_blocks(self):
        with self.assertRaises(ValueError):
            audit.validate_pair(self.repo, self.repo, {self.repo, self.tree})


if __name__ == '__main__':
    unittest.main()
