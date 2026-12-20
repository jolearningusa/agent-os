#!/usr/bin/env python3
"""Link llm-agents shared skills into .claude/skills so Claude Code finds them.

Every folder ``llm-agents/shared/skills/<name>/`` that has a ``SKILL.md`` and
whose name does not start with ``_`` gets a relative symlink
``.claude/skills/<name> -> ../../llm-agents/shared/skills/<name>``. The links
are committed; this script adds links for new shared skills and, with
``--check``, reports links that are missing or point at nothing.

When the llm-agents submodule is not initialized, there is nothing to compare
against, so the script says so and exits 0.
"""

import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SHARED = Path('llm-agents/shared/skills')
LOCAL = Path('.claude/skills')


def shared_skills(root):
    """Names of the shared skills in the submodule, or None when it is absent."""
    shared = root / SHARED
    if not shared.is_dir():
        return None
    return sorted(
        entry.name
        for entry in shared.iterdir()
        if entry.is_dir()
        and not entry.name.startswith(('_', '.'))
        and (entry / 'SKILL.md').is_file()
    )


def link_target(name):
    """Relative link target from .claude/skills; an empty name gives the shared folder."""
    return Path(os.path.normpath(os.path.relpath(SHARED / name, LOCAL)))


def problems(root, names):
    """Return (missing link names, problem lines) for the given shared skills."""
    local = root / LOCAL
    missing, errors = [], []
    for name in names:
        link = local / name
        if link.is_symlink():
            if Path(os.readlink(link)) != link_target(name):
                errors.append(
                    f'{LOCAL / name}: points at {os.readlink(link)}, expected {link_target(name)}'
                )
        elif link.exists():
            errors.append(f'{LOCAL / name}: a repo skill has the same name as a shared skill')
        else:
            missing.append(name)
    if local.is_dir():
        for link in sorted(local.iterdir()):
            shared_link = link.is_symlink() and Path(
                os.path.normpath(os.readlink(link))
            ).parent == link_target('')
            if shared_link and link.name not in names:
                errors.append(f'{LOCAL / link.name}: links to a shared skill that no longer exists')
    return missing, errors


def main(argv=None, root=ROOT):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        '--check', action='store_true', help='report problems without changing anything'
    )
    args = parser.parse_args(argv)

    names = shared_skills(root)
    if names is None:
        print(f'{SHARED} not found; run: git submodule update --init llm-agents')
        return 0

    missing, errors = problems(root, names)
    if args.check:
        errors += [f'{LOCAL / name}: missing link to shared skill' for name in missing]
    else:
        (root / LOCAL).mkdir(parents=True, exist_ok=True)
        for name in missing:
            (root / LOCAL / name).symlink_to(link_target(name), target_is_directory=True)
            print(f'linked {LOCAL / name} (commit it)')
    for error in errors:
        print(error, file=sys.stderr)
    return 1 if errors else 0


if __name__ == '__main__':
    raise SystemExit(main())
