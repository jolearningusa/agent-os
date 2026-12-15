#!/usr/bin/env python3
"""Check formatting of added Python and coverage of changed lines under scripts/."""

import argparse
import ast
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HUNK = re.compile(r'^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@')
FORMAT_PREFIXES = ('scripts/', 'tests/')
COVERAGE_PREFIX = 'scripts/'
PRAGMA = 'pragma: no cover'


def git(root, args):
    return subprocess.run(
        ['git', '-C', str(root), *args],
        capture_output=True,
        text=True,
    )


def base_ready(root, base):
    if git(root, ['rev-parse', '--verify', '--quiet', base]).returncode == 0:
        return True
    print(f'{base}: fetch the base first (git fetch origin main)', file=sys.stderr)
    return False


def parse_unified_diff(text):
    files = {}
    current = None
    for line in text.splitlines():
        if line.startswith('+++ '):
            path = line[4:].strip()
            if path.startswith('"') and path.endswith('"'):
                path = path[1:-1]
            if path == '/dev/null':
                current = None
                continue
            current = path[2:] if path.startswith('b/') else path
            files.setdefault(current, set())
        elif current and line.startswith('@@'):
            match = HUNK.match(line)
            if not match:
                continue
            start = int(match.group(1))
            count = int(match.group(2) or '1')
            if count:
                files[current].update(range(start, start + count))
    return files


def python_paths(paths, prefixes):
    chosen = {}
    for path, lines in paths.items():
        if path.endswith('.py') and path.startswith(prefixes):
            chosen[path] = lines
    return chosen


def tracked_changes(root, base):
    result = git(
        root, ['diff', '-U0', '--no-color', '--find-renames', base, '--', 'scripts', 'tests']
    )
    if result.returncode != 0:
        print(result.stderr.strip() or 'git diff failed', file=sys.stderr)
        return None
    return parse_unified_diff(result.stdout)


def untracked_python(root, prefixes):
    result = git(root, ['ls-files', '--others', '--exclude-standard', '--', 'scripts', 'tests'])
    if result.returncode != 0:
        print(result.stderr.strip() or 'git ls-files failed', file=sys.stderr)
        return None
    files = {}
    for path in result.stdout.splitlines():
        if path.endswith('.py') and path.startswith(prefixes):
            file_path = root / path
            if file_path.is_file():
                files[path] = set(
                    range(1, len(file_path.read_text(encoding='utf-8').splitlines()) + 1)
                )
    return files


def added_python(root, base):
    diff = git(
        root,
        [
            'diff',
            '--name-only',
            '--diff-filter=A',
            '--find-renames',
            base,
            '--',
            'scripts',
            'tests',
        ],
    )
    if diff.returncode != 0:
        print(diff.stderr.strip() or 'git diff failed', file=sys.stderr)
        return None
    names = {
        path
        for path in diff.stdout.splitlines()
        if path.endswith('.py') and path.startswith(FORMAT_PREFIXES)
    }
    extra = untracked_python(root, FORMAT_PREFIXES)
    if extra is None:
        return None
    names.update(extra)
    return sorted(names)


def statement_spans(source):
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return None
    spans = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.stmt) or not hasattr(node, 'lineno'):
            continue
        value = getattr(node, 'value', None)
        if (
            isinstance(node, ast.Expr)
            and isinstance(value, ast.Constant)
            and isinstance(value.value, str)
        ):
            continue
        spans.append((node.lineno, node.end_lineno or node.lineno))
    return spans


def coverage_record(files, path, root):
    if path in files:
        return files[path]
    absolute = str((root / path).resolve())
    if absolute in files:
        return files[absolute]
    for key, value in files.items():
        normalized = key.replace('\\', '/')
        if normalized == path or normalized.endswith('/' + path):
            return value
    return None


def uncovered(source, changed, record):
    spans = statement_spans(source)
    if spans is None:
        return None
    if record is None:
        bad = set()
        for start, end in spans:
            bad.update(set(range(start, end + 1)) & changed)
        return bad
    missing = set(record.get('missing_lines') or [])
    excluded = set(record.get('excluded_lines') or [])
    expanded = set()
    for start, end in spans:
        if start in missing:
            expanded.update(range(start, end + 1))
    return (expanded & changed) - excluded


def pragma_lines(source, changed):
    found = []
    rows = source.splitlines()
    for number in sorted(changed):
        if number < 1 or number > len(rows):
            continue
        line = rows[number - 1]
        comment = line.split('#', 1)[1] if '#' in line else ''
        if PRAGMA in comment:
            found.append(number)
    return found


def format_added(root, base):
    if not base_ready(root, base):
        return 2
    files = added_python(root, base)
    if files is None:
        return 2
    if not files:
        print('PASS: no added Python files')
        return 0
    command = [
        sys.executable,
        '-m',
        'ruff',
        'format',
        '--check',
        '--config',
        str(ROOT / 'pyproject.toml'),
        *[str(root / path) for path in files],
    ]
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0:
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
        print(f'FAIL: added Python is not Ruff-formatted ({len(files)} files)')
        return 1
    print(f'PASS: {len(files)} added Python files formatted')
    return 0


def diff_coverage(root, base, coverage_path):
    if not base_ready(root, base):
        return 2
    if not coverage_path.is_file():
        print(f'{coverage_path}: coverage JSON is missing', file=sys.stderr)
        return 2
    try:
        payload = json.loads(coverage_path.read_text(encoding='utf-8'))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        print(f'{coverage_path}: unreadable coverage JSON ({exc})', file=sys.stderr)
        return 2
    changed = tracked_changes(root, base)
    extra = untracked_python(root, (COVERAGE_PREFIX,))
    if changed is None or extra is None:
        return 2
    changed = python_paths(changed, (COVERAGE_PREFIX,))
    for path, lines in extra.items():
        changed.setdefault(path, set()).update(lines)
    reports = []
    checked = 0
    measured = payload.get('files') or {}
    for path in sorted(changed):
        file_path = root / path
        if not file_path.is_file():
            continue
        source = file_path.read_text(encoding='utf-8')
        lines = changed[path]
        checked += len(lines)
        for number in pragma_lines(source, lines):
            reports.append(f'{path}:{number}: do not exclude a changed line from coverage')
        missing = uncovered(source, lines, coverage_record(measured, path, root))
        if missing is None:
            reports.append(f'{path}: changed Python does not parse')
            continue
        for number in sorted(missing):
            reports.append(f'{path}:{number}: changed line not covered')
    if reports:
        print('\n'.join(reports))
        print(f'FAIL: {len(reports)} coverage violations')
        return 1
    print(f'PASS: changed-line coverage; {checked} changed lines checked')
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('format-added', 'diff-coverage'))
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--base', default='origin/main')
    parser.add_argument('--coverage', type=Path)
    args = parser.parse_args(argv)
    root = args.root.resolve()
    if args.command == 'format-added':
        return format_added(root, args.base)
    if args.coverage is None:
        print('diff-coverage requires --coverage', file=sys.stderr)
        return 2
    return diff_coverage(root, args.base, args.coverage)


if __name__ == '__main__':
    raise SystemExit(main())
