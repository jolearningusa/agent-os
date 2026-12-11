#!/usr/bin/env python3
"""Render real CLI output into a PNG for PR verification evidence.

Runs the commands for real, captures their exact stdout/stderr and exit code,
then draws them as a terminal screenshot. Nothing is simulated.
"""

import subprocess
import sys
import textwrap
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'docs' / 'evidence' / 'dsh-deploy-verification.png'
SCRIPT = 'scripts/dsh/deploy_dsh.py'

BG = (30, 33, 39)
BAR = (43, 47, 54)
TEXT = (222, 226, 230)
DIM = (139, 148, 158)
GREEN = (126, 211, 133)
RED = (240, 113, 113)
CYAN = (126, 200, 227)
YELLOW = (229, 192, 123)

COMMANDS = [
    ('list targets', [sys.executable, SCRIPT, 'list-targets']),
    ('list profiles', [sys.executable, SCRIPT, 'list-profiles']),
    ('check-only: cloud-vm / headless', [sys.executable, SCRIPT, 'cloud-vm', '--profile', 'headless', '--check-only']),
    ('check-only: windows-wsl / sdk', [sys.executable, SCRIPT, 'windows-wsl', '--profile', 'sdk', '--check-only']),
    ('error path: unknown target', [sys.executable, SCRIPT, 'solaris']),
]

FONT_CANDIDATES = [
    'C:/Windows/Fonts/CascadiaMono.ttf',
    'C:/Windows/Fonts/consola.ttf',
    '/System/Library/Fonts/Menlo.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
]


def load_font(size):
    for path in FONT_CANDIDATES:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def classify(line):
    if '[PASS]' in line or line.startswith('PASS:'):
        return GREEN
    if '[FAIL]' in line or line.startswith('FAIL') or 'ERROR:' in line:
        return RED
    if line.startswith('###') or line.startswith('==='):
        return CYAN
    if '[SKIP]' in line:
        return YELLOW
    if line.strip().startswith('export '):
        return CYAN
    return TEXT


def draw_text(draw, xy, text, font, fill):
    draw.text(xy, text, font=font, fill=fill)
    return draw.textbbox(xy, text, font=font)[2]


def main():
    font = load_font(14)
    bold = load_font(14)
    line_h = 21
    pad = 20
    width = 1380
    wrap_cols = 132

    rows = []
    results = []
    for label, cmd in COMMANDS:
        prompt = '$ python3 ' + ' '.join(cmd[2:])
        rows.append(('cmd', prompt))
        proc = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True)
        body = (proc.stdout + proc.stderr).rstrip('\n')
        for raw in body.splitlines():
            for piece in (textwrap.wrap(raw, wrap_cols) or ['']):
                rows.append(('out', piece))
        rows.append(('out', f'[exit {proc.returncode}]'))
        rows.append(('gap', ''))
        results.append((label, proc.returncode))

    height = pad * 2 + 42 + len(rows) * line_h
    img = Image.new('RGB', (width, height), BG)
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 0, width, 42], fill=BAR)
    for i, color in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
        draw.ellipse([16 + i * 22, 15, 28 + i * 22, 27], fill=color)
    draw.text((92, 13), 'DSH deploy verification  ·  scripts/dsh/deploy_dsh.py', font=font, fill=DIM)

    y = 42 + pad
    for kind, text in rows:
        if kind == 'gap':
            y += line_h
            continue
        x = pad
        if kind == 'cmd':
            draw.text((x, y), text, font=bold, fill=CYAN)
        else:
            draw.text((x, y), text, font=font, fill=classify(text))
        y += line_h

    OUT.parent.mkdir(parents=True, exist_ok=True)
    img.save(OUT)
    print(f'wrote {OUT} ({img.width}x{img.height})')
    for label, code in results:
        print(f'  {label}: exit {code}')


if __name__ == '__main__':
    main()
