"""Age-gated, lease-protected cleanup. Preview is the default."""
import argparse
import json
import re
import subprocess
from datetime import datetime, timedelta, timezone


def gh(path, pages=False):
    args = ['gh', 'api', path]
    if pages:
        args += ['--paginate', '--slurp']
    value = json.loads(subprocess.check_output(args, text=True, timeout=120))
    return [item for page in value for item in page] if pages else value


def eligible(branch, pulls, repo, default, now, days):
    name = branch['name']
    if name in {'main', default} or branch['protected']:
        return None
    if not re.match(r'^(feature|fix|hotfix|refactor|test|docs|chore|course|content|claude)/', name):
        return None
    related = [p for p in pulls if p['head']['ref'] == name]
    if not related or any(p['state'] == 'open' for p in related):
        return None
    latest = max(related, key=lambda p: p['number'])
    if (not latest.get('merged_at') or latest['base']['ref'] != 'main'
            or not latest['head'].get('repo') or latest['head']['repo']['full_name'] != repo
            or latest['head']['sha'] != branch['commit']['sha']):
        return None
    merged = datetime.fromisoformat(latest['merged_at'].replace('Z', '+00:00'))
    if now - merged < timedelta(days=days):
        return None
    return {'branch': name, 'sha': branch['commit']['sha'], 'pr': latest['number'],
            'merged_at': latest['merged_at'], 'merge_sha': latest['merge_commit_sha']}


def inventory(repo, now, days):
    settings = gh(f'repos/{repo}')
    pulls = gh(f'repos/{repo}/pulls?state=all&per_page=100', True)
    branches = gh(f'repos/{repo}/branches?per_page=100', True)
    candidates = []
    for branch in branches:
        item = eligible(branch, pulls, repo, settings['default_branch'], now, days)
        if item:
            candidates.append(item)
    return candidates


def revalidate(repo, candidate, now, days):
    from urllib.parse import quote
    settings = gh(f'repos/{repo}')
    branch = gh(f'repos/{repo}/branches/{quote(candidate["branch"], safe="")}')
    pull = gh(f'repos/{repo}/pulls/{candidate["pr"]}')
    current = gh(f'repos/{repo}/pulls?state=all&per_page=100', True)
    # Detail endpoint and fresh full inventory must both agree with the planned PR.
    if not pull.get('merged') or pull['head']['sha'] != candidate['sha']:
        raise ValueError('PR changed')
    item = eligible(branch, current, repo, settings['default_branch'], now, days)
    if item != candidate:
        raise ValueError('branch or PR changed')
    comparison = gh(f'repos/{repo}/compare/{candidate["merge_sha"]}...main')
    if comparison['status'] not in {'ahead', 'identical'}:
        raise ValueError('merge is not in main')


def delete(repo, candidate):
    if candidate['branch'] == 'main':
        raise ValueError('main must never be deleted')
    ref = 'refs/heads/' + candidate['branch']
    # Explicit URL binds deletion to the repository audited, not a caller's origin.
    subprocess.run(['git', 'push', '--porcelain',
                    f'--force-with-lease={ref}:{candidate["sha"]}',
                    f'https://github.com/{repo}.git', ':' + ref], check=True, timeout=120,
                   stdout=subprocess.PIPE, text=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--min-age-days', type=int, default=7)
    parser.add_argument('--delete', action='store_true')
    args = parser.parse_args(argv)
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', args.repo) or args.min_age_days < 0:
        parser.error('invalid repository or age')
    now = datetime.now(timezone.utc)
    for candidate in inventory(args.repo, now, args.min_age_days):
        revalidate(args.repo, candidate, now, args.min_age_days)
        print(json.dumps({**candidate, 'action': 'delete' if args.delete else 'dry-run'}), flush=True)
        if args.delete:
            delete(args.repo, candidate)
            print(json.dumps({**candidate, 'action': 'deleted'}), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
