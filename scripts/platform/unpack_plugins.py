#!/usr/bin/env python3
"""Unpack Claude Code and OpenAI Codex plugins from llm-agents for DSH.

Spec: docs/dsh_specs/dsh-workspaces-specialists.md (W2 plugin unpacker).
Uses only the Python standard library so it runs on any host without extra
packages. Writes plain YAML (never ``!!js`` tags).
"""

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path

KEBAB_RE = re.compile(r'^[a-z0-9]+(-[a-z0-9]+)*$')
NON_SERVER_CHAR_RE = re.compile(r'[^A-Za-z0-9_-]')
MANIFEST_PATHS = (
    ('claude', Path('.claude-plugin') / 'plugin.json'),
    ('codex', Path('.codex-plugin') / 'plugin.json'),
)


def detect_plugin(plugin_dir: Path) -> tuple[str, dict]:
    """Return ``(format, manifest)`` for a Claude or Codex plugin folder."""
    for fmt, rel in MANIFEST_PATHS:
        manifest_path = plugin_dir / rel
        if manifest_path.is_file():
            try:
                data = json.loads(manifest_path.read_text(encoding='utf-8'))
            except (OSError, UnicodeError, json.JSONDecodeError) as exc:
                raise ValueError(f'invalid {rel}: {exc}') from exc
            if not isinstance(data, dict):
                raise ValueError(f'{rel} must contain a JSON object')
            return fmt, data
    raise ValueError('missing .claude-plugin/plugin.json or .codex-plugin/plugin.json')


def validate_safe_tree(root: Path) -> None:
    """Reject symlinks whose target escapes ``root``."""
    resolved_root = root.resolve()
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for entry in (*dirnames, *filenames):
            candidate = Path(dirpath) / entry
            if candidate.is_symlink():
                target = candidate.resolve()
                try:
                    target.relative_to(resolved_root)
                except ValueError as exc:
                    raise ValueError(f'symlink escapes plugin root: {entry}') from exc


def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Parse simple ``key: value`` YAML frontmatter from a Markdown file."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != '---':
        return {}, text
    fields: dict[str, str] = {}
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == '---':
            end_idx = idx
            break
        if ':' in lines[idx]:
            key, val = lines[idx].split(':', 1)
            fields[key.strip()] = val.strip().strip('\'"')
    if end_idx is None:
        return {}, text
    return fields, '\n'.join(lines[end_idx + 1 :]).strip()


def substitute_vars(value: str, plugin_root: str) -> str:
    """Replace plugin-root placeholders with the read-only mount path."""
    return value.replace('${CLAUDE_PLUGIN_ROOT}', plugin_root).replace(
        '${PLUGIN_ROOT}', plugin_root
    )


def safe_server_name(raw_name: str, plugin_name: str, used: set[str]) -> str:
    """Return a unique DSH ``serverName`` matching ``[A-Za-z0-9_-]{1,32}``."""
    base = NON_SERVER_CHAR_RE.sub('_', raw_name).strip('_') or 'mcp'
    candidate = base[:32]
    if candidate not in used:
        used.add(candidate)
        return candidate
    prefixed = f'{NON_SERVER_CHAR_RE.sub("_", plugin_name)}_{base}'[:32]
    if prefixed not in used:
        used.add(prefixed)
        return prefixed
    counter = 2
    while True:
        suffix = f'_{counter}'
        numbered = f'{prefixed[: 32 - len(suffix)]}{suffix}'
        if numbered not in used:
            used.add(numbered)
            return numbered
        counter += 1


def load_mcp_servers(plugin_dir: Path, manifest: dict) -> dict[str, dict]:
    """Read MCP server definitions from ``.mcp.json`` and ``plugin.json``."""
    servers: dict[str, dict] = {}
    inline = manifest.get('mcpServers')
    if isinstance(inline, dict):
        for key, value in inline.items():
            if isinstance(value, dict):
                servers[str(key)] = value
    mcp_file = plugin_dir / '.mcp.json'
    if mcp_file.is_file():
        raw = json.loads(mcp_file.read_text(encoding='utf-8'))
        if not isinstance(raw, dict):
            raise ValueError('.mcp.json must contain a JSON object')
        mapping = raw.get('mcpServers') if isinstance(raw.get('mcpServers'), dict) else raw
        for key, value in mapping.items():
            if isinstance(value, dict):
                servers[str(key)] = value
    return servers


def _string_dict(raw: object) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    return {str(k): str(v) for k, v in raw.items() if isinstance(v, (str, int, float, bool))}


def build_mcp_row(
    plugin_name: str,
    raw_name: str,
    spec: dict,
    plugin_root: str,
    used_servers: set[str],
) -> dict | None:
    """Convert one ``.mcp.json`` entry into a ``@deepseek-ai/dsh-mcp-client`` row."""
    command = spec.get('command')
    url = spec.get('url')
    if isinstance(command, str) and command.strip():
        server_name = safe_server_name(raw_name, plugin_name, used_servers)
        raw_args = spec.get('args')
        args = (
            [substitute_vars(str(a), plugin_root) for a in raw_args]
            if isinstance(raw_args, list)
            else []
        )
        cfg: dict[str, object] = {
            'transport': 'stdio',
            'serverName': server_name,
            'command': substitute_vars(command.strip(), plugin_root),
            'args': args,
            'failOnStartupError': False,
        }
        env_map = _string_dict(spec.get('env'))
        if env_map:
            cfg['env'] = env_map
        cwd = spec.get('cwd')
        if isinstance(cwd, str) and cwd.strip():
            cfg['cwd'] = substitute_vars(cwd.strip(), plugin_root)
        return {
            'id': f'catalog-plugin-{plugin_name}-mcp-{server_name}',
            'name': '@deepseek-ai/dsh-mcp-client',
            'config': cfg,
        }
    if isinstance(url, str) and url.strip():
        server_name = safe_server_name(raw_name, plugin_name, used_servers)
        cfg = {
            'transport': 'streamable-http',
            'serverName': server_name,
            'url': substitute_vars(url.strip(), plugin_root),
            'failOnStartupError': False,
        }
        headers = _string_dict(spec.get('headers'))
        if headers:
            cfg['headers'] = headers
        return {
            'id': f'catalog-plugin-{plugin_name}-mcp-{server_name}',
            'name': '@deepseek-ai/dsh-mcp-client',
            'config': cfg,
        }
    return None


def build_hooks_row(plugin_name: str, fmt: str, plugin_dir: Path, plugin_root: str) -> dict | None:
    """Convert ``hooks/hooks.json`` into a DSH hooks-bridge row."""
    hooks_file = plugin_dir / 'hooks' / 'hooks.json'
    if not hooks_file.is_file():
        return None
    raw = json.loads(hooks_file.read_text(encoding='utf-8'))
    if not isinstance(raw, dict):
        raise ValueError('hooks/hooks.json must contain a JSON object')
    config_path = f'{plugin_root}/hooks/hooks.json'
    if fmt == 'codex':
        return {
            'id': f'catalog-plugin-{plugin_name}-hooks',
            'name': '@deepseek-ai/dsh-hooks-codex',
            'config': {'configPath': config_path},
        }
    return {
        'id': f'catalog-plugin-{plugin_name}-hooks',
        'name': '@deepseek-ai/dsh-hooks-claude-code',
        'config': {'configPath': config_path, 'pluginRoot': plugin_root},
    }


def build_agent_rows(plugin_name: str, plugin_dir: Path, warnings: list[str]) -> list[dict]:
    """Convert ``agents/*.md`` files into ``@deepseek-ai/dsh-agent-preset`` rows."""
    agents_dir = plugin_dir / 'agents'
    if not agents_dir.is_dir():
        return []
    rows: list[dict] = []
    for agent_file in sorted(agents_dir.glob('*.md')):
        fields, body = parse_frontmatter(agent_file.read_text(encoding='utf-8'))
        slug = fields.get('name') or agent_file.stem
        if not KEBAB_RE.match(slug):
            warnings.append(f'skip agent {plugin_name}/{agent_file.name}: name must be kebab-case')
            continue
        if not body:
            warnings.append(f'skip agent {plugin_name}/{agent_file.name}: empty prompt body')
            continue
        preset_id = f'plugin-{plugin_name}--{slug}'
        preset_cfg: dict[str, object] = {
            'id': preset_id,
            'name': f'{slug} ({plugin_name})',
            'plugins': [
                {
                    'id': 'persona',
                    'name': '@deepseek-ai/dsh-persona',
                    'config': {'prefix': body},
                }
            ],
        }
        if fields.get('description'):
            preset_cfg['description'] = fields['description']
        rows.append(
            {
                'id': f'preset-{preset_id}',
                'name': '@deepseek-ai/dsh-agent-preset',
                'config': preset_cfg,
            }
        )
    return rows


def _yaml_scalar(value: object) -> str:
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (int, float)):
        return str(value)
    return json.dumps(str(value), ensure_ascii=False)


def _render_yaml(value: object, indent: int = 0) -> list[str]:
    prefix = ' ' * indent
    if isinstance(value, dict):
        if not value:
            return [f'{prefix}{{}}']
        lines: list[str] = []
        for key, item in value.items():
            if isinstance(item, (dict, list)) and item:
                lines.append(f'{prefix}{key}:')
                lines.extend(_render_yaml(item, indent + 2))
            elif isinstance(item, dict):
                lines.append(f'{prefix}{key}: {{}}')
            elif isinstance(item, list):
                lines.append(f'{prefix}{key}: []')
            else:
                lines.append(f'{prefix}{key}: {_yaml_scalar(item)}')
        return lines
    if isinstance(value, list):
        if not value:
            return [f'{prefix}[]']
        lines = []
        for item in value:
            if isinstance(item, dict) and item:
                nested = _render_yaml(item, indent + 2)
                lines.append(f'{prefix}- {nested[0].lstrip()}')
                lines.extend(nested[1:])
            else:
                lines.append(f'{prefix}- {_yaml_scalar(item)}')
        return lines
    return [f'{prefix}{_yaml_scalar(value)}']


def render_patch_yaml(rows: list[dict]) -> str:
    """Render Cordis ``- insert:`` patch YAML with plain values only (no ``!!js``)."""
    header = '# Generated by scripts/platform/unpack_plugins.py from llm-agents catalog/plugins.\n'
    return header + '\n'.join(_render_yaml([{'insert': rows}])) + '\n'


def load_opt_in_plugins(repo_dir: Path) -> set[str]:
    """Return plugin names marked ``default_for: opt-in`` in ``catalog/catalog.json``."""
    catalog_file = repo_dir / 'catalog' / 'catalog.json'
    if not catalog_file.is_file():
        return set()
    try:
        data = json.loads(catalog_file.read_text(encoding='utf-8'))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return set()
    entries = data.get('entries') if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return set()
    return {
        entry['name']
        for entry in entries
        if isinstance(entry, dict)
        and entry.get('kind') == 'plugin'
        and entry.get('default_for') == 'opt-in'
        and isinstance(entry.get('name'), str)
    }


def _copy_plugin_skills(
    plugin_name: str, plugin_dir: Path, skills_dest: Path, warnings: list[str]
) -> list[str]:
    copied: list[str] = []
    skills_src = plugin_dir / 'skills'
    if not skills_src.is_dir():
        return copied
    for skill_dir in sorted(p for p in skills_src.iterdir() if p.is_dir()):
        skill_name = skill_dir.name
        if skill_name.startswith('_'):
            continue
        if not KEBAB_RE.match(skill_name):
            warnings.append(f'skip plugin skill {plugin_name}/{skill_name}: must be kebab-case')
            continue
        skill_md = skill_dir / 'SKILL.md'
        if not skill_md.is_file():
            warnings.append(f'skip plugin skill {plugin_name}/{skill_name}: no SKILL.md')
            continue
        fields, _ = parse_frontmatter(skill_md.read_text(encoding='utf-8'))
        if fields.get('name') != skill_name:
            found = fields.get('name') or '<none>'
            warnings.append(
                f'skip plugin skill {plugin_name}/{skill_name}: SKILL.md says name: {found}'
            )
            continue
        target = skills_dest / skill_name
        if target.exists():
            warnings.append(f'skip plugin skill {plugin_name}/{skill_name}: skill already exists')
            continue
        shutil.copytree(skill_dir, target, ignore=shutil.ignore_patterns('logs'))
        copied.append(skill_name)
    return copied


def _read_rows(path: Path, key: str) -> list[dict]:
    """Rows of a catalogd state file. A damaged file stops the unpack."""
    if not path.is_file():
        return []
    data = json.loads(path.read_text(encoding='utf-8'))
    rows = data.get(key) if isinstance(data, dict) else None
    if not isinstance(rows, list):
        raise ValueError(f'{path.name} has no {key} list')
    return [row for row in rows if isinstance(row, dict)]


def admin_installs(catalog_dir: Path, kind: str) -> dict[str, bool]:
    """Names an admin installed through catalogd, and whether each is opt-in."""
    everyone = {
        row.get('slug')
        for row in _read_rows(catalog_dir / 'installed.json', 'entries')
        if row.get('default_for') == 'everyone'
    }
    return {
        row['name']: row['name'] not in everyone
        for row in _read_rows(catalog_dir / 'sources.json', 'installs')
        if row.get('kind') == kind
        and isinstance(row.get('name'), str)
        and KEBAB_RE.match(row['name'])
    }


def _clear_dir_in_place(directory: Path, keep: frozenset[str] = frozenset()) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    for child in directory.iterdir():
        if child.name in keep:
            continue
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child)
        else:
            child.unlink()


def unpack_catalog_plugins(
    repo_dir: Path, catalog_dir: Path, mount_root: str = '/opt/agent-os/catalog'
) -> dict:
    """Unpack ``repo_dir/catalog/plugins/*`` into ``catalog_dir``.

    Plugins an admin installed through catalogd stay as they are; a repo
    plugin of the same name wins.
    """
    plugins_src = repo_dir / 'catalog' / 'plugins'
    plugins_dest = catalog_dir / 'plugins'
    skills_dest = catalog_dir / 'skills'
    patch_file = catalog_dir / 'plugins.patch.yml'
    skills_dest.mkdir(parents=True, exist_ok=True)
    repo_names = {p.name for p in plugins_src.iterdir()} if plugins_src.is_dir() else set()
    installs = {
        name: is_opt_in
        for name, is_opt_in in admin_installs(catalog_dir, 'plugin').items()
        if name not in repo_names and (plugins_dest / name).is_dir()
    }
    _clear_dir_in_place(plugins_dest, frozenset(installs))

    summary: dict[str, list[str]] = {
        'plugins': [],
        'opt_in': [],
        'kept': sorted(installs),
        'skills': [],
        'mcp_servers': [],
        'hooks': [],
        'agents': [],
        'warnings': [],
    }
    rows: list[dict] = []
    used_servers: set[str] = set()
    opt_in = load_opt_in_plugins(repo_dir) - set(installs)
    opt_in |= {name for name, is_opt_in in installs.items() if is_opt_in}

    sources = [p for p in plugins_src.iterdir() if p.is_dir()] if plugins_src.is_dir() else []
    sources += [plugins_dest / name for name in installs]
    if sources:
        for plugin_dir in sorted(sources, key=lambda p: p.name):
            name = plugin_dir.name
            if name.startswith('_'):
                continue
            if not KEBAB_RE.match(name):
                summary['warnings'].append(f'skip plugin {name}: name must be kebab-case')
                continue
            try:
                validate_safe_tree(plugin_dir)
                fmt, manifest = detect_plugin(plugin_dir)
            except ValueError as exc:
                summary['warnings'].append(f'skip plugin {name}: {exc}')
                continue

            if name not in installs:
                shutil.copytree(
                    plugin_dir,
                    plugins_dest / name,
                    ignore=shutil.ignore_patterns('.git', 'logs'),
                )
            if name in opt_in:
                summary['opt_in'].append(name)
                continue

            summary['plugins'].append(name)
            plugin_root = f'{mount_root.rstrip("/")}/plugins/{name}'
            summary['skills'].extend(
                _copy_plugin_skills(name, plugin_dir, skills_dest, summary['warnings'])
            )

            try:
                mcp_servers = load_mcp_servers(plugin_dir, manifest)
            except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
                summary['warnings'].append(f'skip plugin {name} MCP config: {exc}')
                mcp_servers = {}
            for raw_srv, spec in sorted(mcp_servers.items()):
                row = build_mcp_row(name, raw_srv, spec, plugin_root, used_servers)
                if row is not None:
                    rows.append(row)
                    summary['mcp_servers'].append(row['config']['serverName'])

            try:
                hooks_row = build_hooks_row(name, fmt, plugin_dir, plugin_root)
            except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
                summary['warnings'].append(f'skip plugin {name} hooks: {exc}')
                hooks_row = None
            if hooks_row is not None:
                rows.append(hooks_row)
                summary['hooks'].append(name)

            agent_rows = build_agent_rows(name, plugin_dir, summary['warnings'])
            rows.extend(agent_rows)
            summary['agents'].extend(r['config']['id'] for r in agent_rows)

    if rows:
        patch_file.write_text(render_patch_yaml(rows), encoding='utf-8')
    elif patch_file.exists():
        patch_file.unlink()
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('repo_dir', type=Path, help='Checkout of llm-agents')
    parser.add_argument('catalog_dir', type=Path, help='Server catalog directory')
    parser.add_argument(
        '--mount-root',
        default='/opt/agent-os/catalog',
        help='Read-only catalog mount path inside DSH containers',
    )
    parser.add_argument(
        '--installed-skills',
        action='store_true',
        help='Only print the skills an admin installed, one per line',
    )
    args = parser.parse_args(argv)
    if args.installed_skills:
        for name in sorted(admin_installs(args.catalog_dir, 'skill')):
            print(name)
        return 0
    summary = unpack_catalog_plugins(args.repo_dir, args.catalog_dir, args.mount_root)
    for warning in summary['warnings']:
        print(f'unpack-plugins: {warning}', file=sys.stderr)
    plugins = ' '.join(summary['plugins']) or 'none'
    print(
        f'plugins: {len(summary["plugins"])} ({plugins}); '
        f'+{len(summary["skills"])} skills, {len(summary["mcp_servers"])} mcp, '
        f'{len(summary["hooks"])} hooks, {len(summary["agents"])} agents; '
        f'{len(summary["kept"])} admin-installed kept'
    )
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
