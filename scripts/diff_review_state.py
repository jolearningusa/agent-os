#!/usr/bin/env python3
"""Decide what the diff-review skill should do for each pull request.

Read-only: it only calls GET endpoints of the GitHub REST API through `gh api`.
The review itself and any comment posting are done by the agent following
`.claude/skills/diff-review/SKILL.md`.
"""
import argparse
import json
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone

MARKER = re.compile(
    r'<!-- diff-review:v1 head=(?P<head>[0-9a-f]{40}) mode=(?P<mode>full|delta|rereview)'
    r' last=DR(?P<last>\d+) -->')
SHA = re.compile(r'^[0-9a-f]{40}$')


def gh(path, pages=False):
    args = ['gh', 'api', path]
    if pages:
        args += ['--paginate', '--slurp']
    value = json.loads(subprocess.check_output(args, text=True, timeout=120, stdin=subprocess.DEVNULL))
    return [item for page in value for item in page] if pages else value


def marker(head, mode, last):
    if not SHA.match(head) or mode not in {'full', 'delta', 'rereview'} or last < 0:
        raise ValueError('invalid marker fields')
    return f'<!-- diff-review:v1 head={head} mode={mode} last=DR{last} -->'


def prior_reviews(items, trusted):
    """Markers from the trusted account only, oldest first.

    `items` are PR reviews and issue comments. Anyone can paste a marker, so
    markers written by other accounts are ignored; otherwise a third party could
    make the reviewer skip a PR.
    """
    found = []
    for item in items:
        if (item.get('user') or {}).get('login') != trusted:
            continue
        match = MARKER.search(item.get('body') or '')
        if match:
            when = item.get('submitted_at') or item.get('created_at') or ''
            found.append({'id': item.get('id'), 'url': item.get('html_url'), 'at': when,
                          'head': match['head'], 'mode': match['mode'], 'last': int(match['last'])})
    return sorted(found, key=lambda review: (review['at'], review['id'] or 0))


def decide(head, priors, compare_status):
    """Return mode and the commit the review must start from.

    compare_status(old, new) returns the REST compare status of old...new:
    'ahead' means new only adds commits on top of old.
    """
    last = max((review['last'] for review in priors), default=0)
    if not priors:
        return {'mode': 'full', 'since': None, 'next_finding': last + 1}
    latest = priors[-1]
    if latest['head'] == head:
        return {'mode': 'skip', 'since': head, 'next_finding': last + 1}
    try:
        status = compare_status(latest['head'], head)
    except Exception:  # unknown or garbage-collected commit after a force-push
        status = 'unknown'
    mode = 'delta' if status == 'ahead' else 'rereview'
    return {'mode': mode, 'since': latest['head'], 'next_finding': last + 1}


def candidates(pulls, now, merged_hours):
    """Open PRs plus PRs merged within the window, newest first."""
    window = now - timedelta(hours=merged_hours)
    chosen = []
    for pull in pulls:
        merged = pull.get('merged_at')
        if pull['state'] == 'open':
            chosen.append(pull)
        elif merged and datetime.fromisoformat(merged.replace('Z', '+00:00')) >= window:
            chosen.append(pull)
    return sorted(chosen, key=lambda pull: pull['number'], reverse=True)


def plan(repo, trusted, now, merged_hours):
    pulls = gh(f'repos/{repo}/pulls?state=all&sort=updated&direction=desc&per_page=50')

    def compare_status(old, new):
        return gh(f'repos/{repo}/compare/{old}...{new}')['status']

    result = []
    for pull in candidates(pulls, now, merged_hours):
        number = pull['number']
        items = gh(f'repos/{repo}/pulls/{number}/reviews?per_page=100', True)
        items += gh(f'repos/{repo}/issues/{number}/comments?per_page=100', True)
        priors = prior_reviews(items, trusted)
        entry = {'number': number, 'title': pull['title'], 'url': pull['html_url'],
                 'state': 'merged' if pull.get('merged_at') else pull['state'],
                 'draft': pull.get('draft', False), 'head': pull['head']['sha'],
                 'base': pull['base']['sha'], 'base_ref': pull['base']['ref'],
                 'prior_reviews': priors}
        entry.update(decide(pull['head']['sha'], priors, compare_status))
        result.append(entry)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    p_plan = sub.add_parser('plan', help='print the review plan as JSON')
    p_plan.add_argument('--repo', required=True, help='owner/name')
    p_plan.add_argument('--merged-hours', type=int, default=72)
    p_plan.add_argument('--trusted', help='account whose markers count (default: gh api user)')
    p_marker = sub.add_parser('marker', help='print the hidden state marker')
    p_marker.add_argument('--head', required=True)
    p_marker.add_argument('--mode', required=True)
    p_marker.add_argument('--last', type=int, required=True)
    args = parser.parse_args(argv)
    if args.command == 'marker':
        try:
            print(marker(args.head, args.mode, args.last))
        except ValueError as error:
            print(error, file=sys.stderr)
            return 1
        return 0
    trusted = args.trusted or gh('user')['login']
    print(json.dumps(plan(args.repo, trusted, datetime.now(timezone.utc), args.merged_hours),
                     ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
