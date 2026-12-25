"""DSH's fallback sandbox runner in the image (docs/dsh_specs/dsh-docker.md, AC-7)."""

import platform
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = ROOT / 'docker' / 'dsh' / 'Dockerfile'
SOURCE = ROOT / 'vendor/dsh/native/system/packages/entry/src/main.c'
CFLAGS = '-std=c11 -Os -Wall -Wextra -Werror -static -s'


class DshSandboxRunnerTest(unittest.TestCase):
    def test_image_builds_the_landlock_runner_where_dsh_looks_for_it(self):
        text = DOCKERFILE.read_text(encoding='utf-8')
        stage = re.search(r'(?ms)^FROM base AS build\n.*?(?=^FROM )', text).group(0)
        # Both image variants copy or extend /opt/dsh from this stage.
        self.assertIn('native/system/packages/linux-$(node -p process.arch)/bin"', stage)
        self.assertIn(f'gcc {CFLAGS} -o "$dir/landlock-run"', stage)
        self.assertIn('native/system/packages/entry/src/main.c', stage)
        self.assertIn('test -x "$dir/landlock-run"', stage)
        # After DSH's own build, so a change here does not rerun it.
        self.assertLess(stage.index('pnpm run build\n'), stage.index('"$dir/landlock-run"'))

    @unittest.skipUnless(
        platform.system() == 'Linux' and SOURCE.exists() and shutil.which('gcc'),
        'needs Linux, gcc and the vendor/dsh submodule',
    )
    def test_runner_confines_writes_to_the_granted_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            runner = Path(tmp) / 'landlock-run'
            subprocess.run(['gcc', *CFLAGS.split(), '-o', str(runner), str(SOURCE)], check=True)
            if subprocess.run([str(runner), '--probe'], capture_output=True).returncode != 0:
                self.skipTest('this kernel has no Landlock')
            inside, outside = Path(tmp) / 'inside', Path(tmp) / 'outside'
            inside.mkdir()
            outside.mkdir()

            def write(target):
                argv = [
                    str(runner),
                    '--ro',
                    '/',
                    '--rw',
                    str(inside),
                    '--',
                    'sh',
                    '-c',
                    f'echo x > {target}/f',
                ]
                return subprocess.run(argv, capture_output=True, text=True).returncode

            self.assertEqual(write(inside), 0)
            self.assertNotEqual(write(outside), 0)
            self.assertFalse((outside / 'f').exists())


if __name__ == '__main__':
    unittest.main()
