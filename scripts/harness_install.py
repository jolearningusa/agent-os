"""Offline instance installation using the previously approved local L02 toolchain."""

import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import tomllib
from pathlib import Path

from check_harness_config import read_json
from probe_dependencies import digest, requirements, verify, wheel_index

ROOT = Path(__file__).resolve().parents[1]


def clean_env():
    return {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'GIT_OPTIONAL_LOCKS': '0',
            'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}


def checked_run(command, *, env, cwd, timeout=120):
    child = subprocess.Popen(command, env=env, cwd=cwd, text=True, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        stdout, _ = child.communicate(timeout=timeout)
    except (subprocess.TimeoutExpired, KeyboardInterrupt):
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.communicate()
        raise
    if child.returncode:
        raise ValueError('child_failed')
    return stdout


def canonical_hash(config):
    return hashlib.sha256(json.dumps(config, sort_keys=True, separators=(',', ':'),
                                    ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def instance_path(instance_id, *, existing=False):
    if (not re.fullmatch(r'[a-z][a-z0-9-]{0,31}', instance_id)
            or instance_id in {'probe', 'config-check-env'}):
        raise ValueError('invalid_instance')
    base = ROOT / '.local/harness-lab'
    for parent in [ROOT / '.local', base]:
        info = parent.lstat()
        if parent.is_symlink() or not parent.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError('unsafe_parent')
    destination = base / instance_id
    if existing:
        info = destination.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError('unsafe_instance')
        return destination
    if destination.exists() or destination.is_symlink():
        raise ValueError('instance_exists')
    return destination


def private_json(path, value):
    with path.open('x', encoding='utf-8') as stream:
        json.dump(value, stream, sort_keys=True, indent=2, ensure_ascii=False, allow_nan=False)
        stream.write('\n')
    if stat.S_IMODE(path.stat().st_mode) != 0o600:
        raise ValueError('incorrect_file_mode')


def write_receipt(destination, value):
    temporary = destination / 'install-receipt.next.json'
    private_json(temporary, value)
    temporary.replace(destination / 'install-receipt.json')


def verify_install_files(destination, python, receipt):
    """Check the venv target and recorded file bytes before spawning the runtime."""
    if (destination / 'venv/bin/python').resolve(strict=True) != python.resolve(strict=True):
        raise ValueError('interpreter_target_changed')
    for key, path in (
        ('python_executable_sha256', python),
        ('requirements_file_sha256', destination / 'requirements.txt'),
        ('config_file_sha256', destination / 'effective-config.json'),
    ):
        if receipt.get(key) != digest(path):
            raise ValueError('install_file_changed_or_unrecorded')


def install(config_path, instance_id, preflight):
    result = {'schema_version': 1, 'command': 'install', 'scope': 'offline-install',
              'status': 'fail', 'runtime_started': False, 'model_calls': 0}
    stage, owned, destination = 'instance', False, None
    previous_mask = os.umask(0o077)
    try:
        destination = instance_path(instance_id)
        stage = 'preflight'
        checked = preflight(config_path)
        if checked['status'] != 'pass':
            raise ValueError('preflight_failed')
        config, lock = read_json(config_path), read_json(ROOT / 'harness.lock.json')
        if canonical_hash(config) != checked['config_sha256']:
            raise ValueError('config_changed')
        probe = ROOT / '.local/harness-lab/probe'
        manifest = read_json(ROOT / 'configs/probe-runtime-macos-arm64.json')
        stage = 'artifacts'
        source, wheels = probe / 'source', probe / 'verified-wheels'
        if probe.is_symlink() or digest(source / 'uv.lock') != lock['source_files_sha256']['uv.lock']:
            raise ValueError('changed_lock')
        selected = verify(wheels, wheel_index(tomllib.loads((source / 'uv.lock').read_text())['package'],
                                             manifest['packages']), manifest['packages'])
        stage = 'toolchain'
        uv = probe / 'bootstrap/bin/uv'
        python = probe / f"python/cpython-{manifest['python']['version']}-macos-aarch64-none/bin/python3.14"
        for tool in [uv, python]:
            if not tool.resolve().is_relative_to(probe.resolve()) or not tool.is_file() or not os.access(tool, os.X_OK):
                raise ValueError('tool_missing')
        env = clean_env()
        if checked_run([str(uv), '--version'], env=env, cwd=ROOT).split()[:2] != ['uv', manifest['uv']['version']]:
            raise ValueError('uv_version')
        python_sha256 = digest(python)
        runtime = json.loads(checked_run([str(python), '-I', '-B', '-c',
            'import json,platform; print(json.dumps({"version":platform.python_version(),"system":platform.system(),"machine":platform.machine()}))'],
            env=env, cwd=ROOT))
        if runtime != {'version': manifest['python']['version'], **manifest['platform']}:
            raise ValueError('python_version')
        stage = 'create'
        destination.mkdir(mode=0o700)
        owned = True
        for name in ['home', 'tmp', 'data']:
            (destination / name).mkdir(mode=0o700)
        private_json(destination / 'effective-config.json', config)
        requirement_file = destination / 'requirements.txt'
        with requirement_file.open('x') as stream:
            stream.write(requirements(selected))
        receipt = {'schema_version': 1, 'state': 'installing', 'instance_id': instance_id,
                   'source_commit': lock['commit'], 'source_ref': 'probe/source',
                   'config_sha256': canonical_hash(config),
                   'config_file_sha256': digest(destination / 'effective-config.json'),
                   'requirements_file_sha256': digest(requirement_file),
                   'python_executable_sha256': python_sha256,
                   'toolchain_origin': 'existing-approved-l02-local-tools',
                   'uv_version': manifest['uv']['version'], 'python_version': manifest['python']['version']}
        write_receipt(destination, receipt)
        env.update(HOME=str(destination / 'home'), TMPDIR=str(destination / 'tmp'),
                   HERMES_HOME=str(destination / 'data'), UV_CACHE_DIR=str(destination / 'cache'))
        venv = destination / 'venv'
        stage = 'venv'
        checked_run([str(uv), 'venv', '--offline', '--no-config', '--no-python-downloads',
                     '--python', str(python), str(venv)], env=env, cwd=destination)
        stage = 'packages'
        checked_run([str(uv), 'pip', 'install', '--offline', '--no-config', '--no-cache', '--no-index',
                     '--no-deps', '--require-hashes', '--only-binary=:all:', '--python', str(venv / 'bin/python'),
                     '--find-links', str(wheels), '-r', str(requirement_file)], env=env, cwd=destination)
        stage = 'audit'
        verify_install_files(destination, python, receipt)
        audit = json.loads(checked_run([str(venv / 'bin/python'), '-I', '-B',
                          str(ROOT / 'scripts/check_probe_runtime.py')], env=env, cwd=destination))
        if (audit.get('result') != 'pass' or audit.get('mode') != 'installed-runtime'
                or audit.get('packages') != len(manifest['packages']) or audit.get('source_commit') != lock['commit']):
            raise ValueError('audit_failed')
        receipt.update(state='installed', packages=audit['packages'], runtime_audit=audit)
        write_receipt(destination, receipt)
        result.update(status='pass', instance_id=instance_id, state='installed', packages=audit['packages'],
                      source_commit=lock['commit'], config_sha256=receipt['config_sha256'])
    except (Exception, KeyboardInterrupt) as exc:
        result.update(stage=stage, code=stage + '_failed')
        if isinstance(exc, KeyboardInterrupt):
            result['interrupted'] = True
        if owned:
            try:
                shutil.rmtree(destination)
                result['cleanup'] = 'removed-new-instance'
            except OSError:
                result['cleanup'] = 'failed-inspect-owned-instance'
    finally:
        os.umask(previous_mask)
    return result
