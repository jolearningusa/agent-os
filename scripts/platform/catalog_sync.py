#!/usr/bin/env python3
"""Download and sync an open-source Claude Code or OpenAI Codex plugin into llm-agents.

Spec: docs/dsh_specs/dsh-workspaces-specialists.md (catalog-sync).
Copies a pinned commit of an external plugin (single-plugin repo or subpath in
a marketplace repo) into ``<llm-agents>/catalog/plugins/<name>/`` and updates
``<llm-agents>/catalog/catalog.json`` so an admin can review and merge it.
"""

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from scripts.platform.unpack_plugins import (
    KEBAB_RE,
    detect_plugin,
    load_mcp_servers,
    validate_safe_tree,
)


def _run_git(args: list[str], cwd: Path) -> str:
    result = subprocess.run(
        ['git', *args],
        cwd=cwd,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or 'git failed'
        raise RuntimeError(f'git {args[0]} failed: {detail}')
    return result.stdout.strip()


def clone_source(repo: str, ref: str, dest: Path) -> str:
    """Fetch ``ref`` from ``repo`` into ``dest`` and return the pinned 40-char SHA."""
    dest.mkdir(parents=True, exist_ok=True)
    _run_git(['init', '--quiet'], dest)
    _run_git(['remote', 'add', 'origin', repo], dest)
    _run_git(['fetch', '--quiet', '--depth', '1', 'origin', ref], dest)
    _run_git(['checkout', '--quiet', '--force', '--detach', 'FETCH_HEAD'], dest)
    return _run_git(['rev-parse', 'HEAD'], dest)


def discover_plugins(source_root: Path) -> list[dict]:
    """Find every Claude Code or OpenAI Codex plugin directory under ``source_root``."""
    found: list[dict] = []
    for dirpath, dirnames, _ in os.walk(source_root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d != '.git')
        current = Path(dirpath)
        if not (
            (current / '.claude-plugin' / 'plugin.json').is_file()
            or (current / '.codex-plugin' / 'plugin.json').is_file()
        ):
            continue
        try:
            fmt, manifest = detect_plugin(current)
        except ValueError:
            continue
        rel = current.relative_to(source_root).as_posix()
        found.append(
            {
                'path': rel,
                'format': fmt,
                'name': str(manifest.get('name') or current.name),
                'version': str(manifest.get('version') or ''),
                'description': str(manifest.get('description') or ''),
            }
        )
    return found


def _upsert_catalog_json(catalog_dir: Path, entry: dict) -> Path:
    catalog_file = catalog_dir / 'catalog' / 'catalog.json'
    catalog_file.parent.mkdir(parents=True, exist_ok=True)
    if catalog_file.is_file():
        data = json.loads(catalog_file.read_text(encoding='utf-8'))
        entries = list(data.get('entries') or [])
    else:
        data = {'version': 1, 'entries': []}
        entries = []
    entries = [
        item
        for item in entries
        if not (item.get('kind') == entry['kind'] and item.get('name') == entry['name'])
    ]
    entries.append(entry)
    entries.sort(key=lambda item: (str(item.get('kind', '')), str(item.get('name', ''))))
    data['version'] = data.get('version', 1)
    data['entries'] = entries
    catalog_file.write_text(json.dumps(data, indent=2) + '\n', encoding='utf-8')
    return catalog_file


def sync_plugin(
    repo: str,
    catalog_dir: Path,
    *,
    ref: str = 'main',
    subpath: str = '.',
    name: str | None = None,
    default_for: str = 'everyone',
) -> dict:
    """Download an open-source plugin and sync it into ``catalog_dir/catalog/plugins/``."""
    with tempfile.TemporaryDirectory(prefix='catalog-sync-') as tmp:
        src_repo = Path(tmp) / 'repo'
        commit = clone_source(repo, ref, src_repo)
        resolved_root = src_repo.resolve()
        plugin_src = (src_repo / subpath).resolve()
        try:
            rel_subpath = plugin_src.relative_to(resolved_root).as_posix()
        except ValueError as exc:
            raise ValueError(f'--path escapes repository root: {subpath}') from exc
        if not plugin_src.is_dir():
            raise ValueError(f'plugin path not found in repo: {subpath}')

        validate_safe_tree(plugin_src)
        fmt, manifest = detect_plugin(plugin_src)
        plugin_name = name or str(manifest.get('name') or plugin_src.name)
        if not KEBAB_RE.match(plugin_name):
            raise ValueError(f'plugin name must be kebab-case: {plugin_name}')

        dest = catalog_dir / 'catalog' / 'plugins' / plugin_name
        if dest.exists():
            shutil.rmtree(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(plugin_src, dest, ignore=shutil.ignore_patterns('.git', 'logs'))

        entry: dict[str, object] = {
            'name': plugin_name,
            'kind': 'plugin',
            'format': fmt,
            'source': f'catalog/plugins/{plugin_name}',
            'upstream': {'repo': repo, 'commit': commit, 'path': rel_subpath},
            'default_for': default_for,
        }
        if manifest.get('version'):
            entry['version'] = str(manifest['version'])
        if manifest.get('description'):
            entry['description'] = str(manifest['description'])
        _upsert_catalog_json(catalog_dir, entry)

        skills_dir = dest / 'skills'
        skills = (
            sorted(
                p.name for p in skills_dir.iterdir() if p.is_dir() and (p / 'SKILL.md').is_file()
            )
            if skills_dir.is_dir()
            else []
        )
        mcp_servers = sorted(load_mcp_servers(dest, manifest))
        agents_dir = dest / 'agents'
        agents = sorted(p.stem for p in agents_dir.glob('*.md')) if agents_dir.is_dir() else []
        return {
            'name': plugin_name,
            'format': fmt,
            'commit': commit,
            'path': rel_subpath,
            'dest': str(dest),
            'skills': skills,
            'mcp_servers': mcp_servers,
            'has_hooks': (dest / 'hooks' / 'hooks.json').is_file(),
            'agents': agents,
        }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True, help='Git URL or local path of the plugin repo')
    parser.add_argument('--ref', default='main', help='Branch, tag or commit (default: main)')
    parser.add_argument(
        '--path', default='.', help='Subpath to the plugin folder inside a marketplace repo'
    )
    parser.add_argument('--name', help='Override the kebab-case plugin folder name')
    parser.add_argument(
        '--default-for',
        choices=('everyone', 'opt-in'),
        default='everyone',
        help='Catalog visibility default (default: everyone)',
    )
    parser.add_argument(
        '--catalog',
        type=Path,
        help='Path to the llm-agents checkout to sync the plugin into',
    )
    parser.add_argument(
        '--list',
        action='store_true',
        help='List Claude/Codex plugins found in --repo without copying',
    )
    args = parser.parse_args(argv)

    if args.list:
        with tempfile.TemporaryDirectory(prefix='catalog-sync-list-') as tmp:
            src_repo = Path(tmp) / 'repo'
            commit = clone_source(args.repo, args.ref, src_repo)
            plugins = discover_plugins(src_repo)
        if not plugins:
            print(f'no plugins found in {args.repo} ({commit[:7]})')
            return 0
        for item in plugins:
            print(f'{item["format"]}\t{item["name"]}\t{item["path"]}')
        return 0

    if args.catalog is None:
        parser.error('--catalog is required unless --list is set')

    summary = sync_plugin(
        args.repo,
        args.catalog,
        ref=args.ref,
        subpath=args.path,
        name=args.name,
        default_for=args.default_for,
    )
    print(
        f'synced {summary["format"]} plugin {summary["name"]} @ {summary["commit"][:7]} '
        f'-> {summary["dest"]} ({len(summary["skills"])} skills, '
        f'{len(summary["mcp_servers"])} mcp, hooks={summary["has_hooks"]}, '
        f'{len(summary["agents"])} agents)'
    )
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
