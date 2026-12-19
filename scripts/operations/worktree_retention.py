"""Read-only Linux worktree inventory. No apply mode. Python 3.10+."""
import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time


WEB = Path('/opt/3sm')
ACTIVE = Path('/etc/systemd/system/3sm-seo-refresh.service.d/active-release.conf')


def git(root, *args):
    return subprocess.check_output(
        ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, *args],
        env=dict(os.environ, GIT_NO_LAZY_FETCH='1', GIT_NO_REPLACE_OBJECTS='1'),
        stderr=subprocess.DEVNULL, timeout=60)


def inventory(repo):
    result = {}
    try:
        data = git(repo, 'worktree', 'list', '--porcelain', '-z')
    except subprocess.CalledProcessError as error:
        if repo != WEB or error.returncode != 129:
            raise
        # Git 2.34 on the web host: only accept simple, unquoted registry rows.
        data = git(repo, 'worktree', 'list', '--porcelain')
        for line in data.splitlines():
            if line and not re.fullmatch(rb'worktree /opt/3sm[\w.-]*|HEAD [a-f0-9]{40}|branch refs/heads/[\w./-]+|detached|locked|prunable', line):
                raise ValueError('ambiguous legacy registry')
        data = data.replace(b'\n', b'\0')
    for block in data.split(b'\0\0'):
        if not block:
            continue
        row = {}
        for field in os.fsdecode(block).split('\0'):
            key, _, value = field.partition(' ')
            row[key] = value
        path = Path(row.pop('worktree'))
        if path in result or not path.is_absolute():
            raise ValueError('invalid registry')
        result[path] = row
    return result


def trace(link, roots):
    # Resolve one component at a time: realpath alone loses the middle providers.
    todo = list(reversed(link.parts))
    here = Path('/')
    visits = []
    hops = 0
    while todo:
        part = todo.pop()
        if part == '..':
            here = here.parent
            continue
        here = here / part
        if here in roots and here not in visits:
            visits.append(here)
        if stat.S_ISLNK(here.lstat().st_mode):
            hops += 1
            if hops > 40:
                raise OSError('link loop')
            todo.extend(reversed(here.readlink().parts))
            here = here.parent
    link.stat()  # also reject ENOTDIR and kernel resolution failures
    return visits


def release(path, sha):
    match = re.fullmatch(r'3sm-release-([a-f0-9]{8}|[a-f0-9]{40})', path.name)
    return bool(path.parent == WEB.parent and match and sha.startswith(match[1]))


def validate_pair(active, previous, releases):
    if active == previous or not {active, previous} <= releases:
        raise ValueError('unknown active/rollback')
    for tree in (active, previous):
        if not os.access(tree / 'node_modules/.bin/vite', os.X_OK) or not (tree / 'dist/index.html').is_file():
            raise ValueError('missing runtime')


def working_dir(config):
    value, = re.findall(r'^WorkingDirectory=(/opt/3sm-release-[0-9a-f]+)$',
                        config.read_text(), re.M)
    return Path(value)


def inspect_tree(path, row, web, cutoff):
    reasons = [flag for flag in ('locked', 'prunable', 'bare') if flag in row]
    sha = row['HEAD']
    if web:
        if not (path / 'node_modules').is_dir():
            reasons.append('missing-dependencies')
        if not release(path, sha) or 'detached' not in row:
            reasons.append('nonstandard')
    elif not row.get('branch', '').startswith('refs/heads/') or row['branch'] == 'refs/heads/main':
        reasons.append('no-feature-branch')
    marker = path / '.git'
    if not stat.S_ISREG(marker.lstat().st_mode) or path.resolve(strict=True) != path:
        return reasons + ['not-linked-checkout']
    committed = int(git(path, 'show', '-s', '--format=%ct', sha))
    if max(path.stat().st_mtime, marker.stat().st_mtime, committed) >= cutoff:
        reasons.append('recent')
    if git(path, 'rev-parse', 'HEAD').strip().decode() != sha:
        reasons.append('head-drift')
    try:
        git(path, 'merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main')
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        reasons.append('unmerged')
    if any(item and not item.startswith(b'H ') for item in git(path, 'ls-files', '-v', '-z').split(b'\0')):
        reasons.append('hidden-index')
    status = git(path, 'status', '--porcelain=v1', '-z', '--ignored',
                 '--untracked-files=normal', '--ignore-submodules=none')
    for item in status.split(b'\0'):
        if not item or (item == b'!! node_modules' and (path / 'node_modules').is_symlink()):
            continue
        if web and item in (b'!! .env', b'!! dist/'):
            reasons.append('retain-config-or-dist')
        else:
            reasons.append('local-data' if item.startswith(b'!! ') else 'changes')
    return sorted(set(reasons))


def links(scopes):
    for scope in sorted(scopes):
        data = subprocess.check_output(['find', '-P', scope, '-type', 'l', '-print0'],
                                       stderr=subprocess.DEVNULL, timeout=600)
        for name in data.split(b'\0'):
            if name:
                yield Path(os.fsdecode(name))


def service_paths(roots):
    sources = [Path('/etc/systemd/system'), Path('/etc/nginx'), Path('/var/spool/cron'),
               Path('/usr/local/bin'), WEB / 'scripts', *Path('/etc').glob('cron*'),
               *WEB.glob('*.sh')]
    result = subprocess.run(['grep', '-rhoE', '/opt/3sm-release-[[:alnum:]._-]+', *sources],
                            capture_output=True, timeout=60)
    if result.returncode != 0:
        raise ValueError('service scan failed')
    return roots.intersection(Path(os.fsdecode(s)) for s in result.stdout.splitlines())


def processes(roots, web, errors):
    # Never emit command lines, descriptor names or environment values.
    busy = set()
    for pid in Path('/proc').iterdir():
        if not pid.name.isdigit():
            continue
        try:
            if not web and pid.stat().st_uid != os.getuid():
                continue
            data = (pid / 'cmdline').read_bytes()
            for handle in [pid / 'cwd', pid / 'exe', *(pid / 'fd').iterdir()]:
                try:
                    data += b'\0' + os.fsencode(os.readlink(handle))
                except FileNotFoundError:
                    continue
            busy.update(p for p in roots if os.fsencode(p) in data)
        except PermissionError:
            if 'process-visibility' not in errors:
                errors.append('process-visibility')
        except (FileNotFoundError, ProcessLookupError):
            continue
    return busy


def report(repo, scope, rollback, keep):
    web = repo == WEB
    if not web and (scope == Path('/') or scope == Path.home()):
        raise ValueError('scope too broad')
    if web != (rollback is not None) or (not web and (repo.is_relative_to('/opt') or scope.is_relative_to('/opt'))):
        raise ValueError('wrong host mode')
    rows = inventory(repo)
    roots = set(rows)
    protected = {next(iter(rows)), repo, *keep}
    if not protected <= roots:
        raise ValueError('unregistered path')
    scopes = {scope, *(p for p in roots if not p.is_relative_to(scope))}
    if web:
        active, previous = working_dir(ACTIVE), working_dir(rollback)
        loaded = subprocess.check_output(['systemctl', 'show', '-p', 'WorkingDirectory',
                                          '--value', '3sm-seo-refresh.service']).strip()
        if loaded != os.fsencode(active):
            raise ValueError('service drift')
        validate_pair(active, previous, {p for p in rows if release(p, rows[p]['HEAD'])})
        protected.update((active, previous))
        scopes.update([Path('/var/www/3sm'), Path('/var/backups/3sm')])
    errors = []
    chains = {}
    providers = set()
    targets = set()
    for path in roots:
        if path.resolve(strict=True) != path:
            raise ValueError('aliased worktree')
        modules = path / 'node_modules'
        if modules.is_dir():
            targets.add(modules.resolve(strict=True))
        elif modules.is_symlink() or modules.exists():
            errors.append('bad-dependency')
    busy = processes(roots, web, errors)
    # With incomplete /proc visibility no review is possible. Still trace every
    # root dependency chain, but avoid the expensive recursive scan on busy hosts.
    partial = bool(errors)
    direct = (p / 'node_modules' for p in roots if (p / 'node_modules').is_symlink())
    for link in (direct if partial else links(scopes)):
        try:
            visits = trace(link, roots)
        except OSError:
            errors.append('unresolved-link')
            continue
        for target in visits:
            if not link.is_relative_to(target):
                providers.add(target)
        if link.name == 'node_modules' and link.parent in roots:
            chains[str(link.parent)] = list(map(str, visits))
    if not partial:
        busy.update(processes(roots, web, errors))
    referenced = service_paths(roots) if web else set()
    cutoff = time.time() - (7 if web else 14) * 86400
    results = []
    for path, row in rows.items():
        reasons = []
        if not web and re.search(r'backup|evidence|quarant|rollback|release|archive|rescue',
                                 path.name + '/' + row.get('branch', ''), re.I):
            reasons.append('special-purpose')
        if path in protected or path.parent != scope or Path.cwd().is_relative_to(path):
            reasons.append('reserved')
        if path in providers:
            reasons.append('provider')
        if path in referenced:
            reasons.append('service-or-script')
        if path in busy:
            reasons.append('process')
        if any(other != path and other.is_relative_to(path) for other in roots):
            reasons.append('nested-tree')
        if partial:
            reasons.append('incomplete-scan')
        elif path.parent == scope and path != next(iter(rows)):
            reasons.extend(inspect_tree(path, row, web, cutoff))
        results.append(dict(path=str(path), sha=row['HEAD'], branch=row.get('branch'), hold=reasons))
    if web and (working_dir(ACTIVE), working_dir(rollback)) != (active, previous):
        errors.append('release-drift')
    if inventory(repo) != rows:
        errors.append('registry-drift')
    return dict(dry_run=True, errors=errors, dependency_targets=len(targets), chains=chains,
                active=str(active) if web else None, previous=str(previous) if web else None,
                trees=results, review=[] if errors else [r['path'] for r in results if not r['hold']])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--web-rollback-config', type=Path)
    mode.add_argument('--local-root', type=Path)
    parser.add_argument('--keep', action='append', type=Path, default=[])
    args = parser.parse_args()
    try:
        repo = WEB if args.web_rollback_config else Path(os.fsdecode(git('.', 'rev-parse', '--show-toplevel').rstrip(b'\n')))
        scope = WEB.parent if args.web_rollback_config else args.local_root.resolve(strict=True)
        output = report(repo, scope, args.web_rollback_config, args.keep)
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
        output = dict(dry_run=True, errors=[type(error).__name__], review=[])
    print(json.dumps(output))
    return 2 if output['errors'] else 0


if __name__ == '__main__':
    raise SystemExit(main())
