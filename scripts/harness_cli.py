"""Read-only project CLI. Does not install or execute a harness or model."""

import argparse
import hashlib
import json
import os
import platform
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))


def report():
    return {'schema_version': 1, 'command': 'doctor', 'status': 'fail',
            'scope': 'offline-input-audit', 'checks': [], 'runtime_started': False, 'model_calls': 0}


try:
    from check_harness_config import read_json, validate
    from check_hermes_sandbox import SUPPORT, SUPPORT_SHA256
    from check_probe_runtime import audit_source
    from probe_dependencies import verify, wheel_index
except (ImportError, SystemExit):
    failure = report()
    failure['checks'].append({'name': 'bootstrap', 'status': 'fail', 'code': 'config_dependencies_missing'})
    print(json.dumps(failure, sort_keys=True))
    raise SystemExit(1)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError('invalid_arguments')


def check_platform():
    if ((platform.system(), platform.machine(), platform.mac_ver()[0]) != ('Darwin', 'arm64', '14.4.1')
            or hashlib.sha256(SUPPORT.read_bytes()).hexdigest() != SUPPORT_SHA256
            or not os.access('/usr/bin/sandbox-exec', os.X_OK)):
        raise ValueError('unsupported_platform')


def doctor(config_path):
    result = report()
    stage = 'config'
    try:
        config, lock = read_json(config_path), read_json(ROOT / 'harness.lock.json')
        if validate(config, lock):
            raise ValueError('invalid_config')
        result['checks'].append({'name': stage, 'status': 'pass'})
        stage = 'platform'
        check_platform()
        result['checks'].append({'name': stage, 'status': 'pass'})
        source = ROOT / '.local/harness-lab/probe/source'
        stage = 'source'
        if audit_source(source, lock):
            raise ValueError('unverified_source')
        result['checks'].append({'name': stage, 'status': 'pass'})
        stage = 'wheels'
        expected = read_json(ROOT / 'configs/probe-runtime-macos-arm64.json')['packages']
        packages = tomllib.loads((source / 'uv.lock').read_text())['package']
        selected = verify(ROOT / '.local/harness-lab/probe/verified-wheels',
                          wheel_index(packages, expected), expected)
        result['checks'].append({'name': stage, 'status': 'pass'})
        result.update(status='pass', source_commit=lock['commit'], wheels_verified=len(selected),
                      source_files_verified=len(lock['source_files_sha256']),
                      config_sha256=hashlib.sha256(json.dumps(config, sort_keys=True, separators=(',', ':'),
                                                           ensure_ascii=False, allow_nan=False).encode()).hexdigest())
    except Exception:
        # Never print checker exceptions, config values, paths or subprocess output.
        result['checks'].append({'name': stage, 'status': 'fail', 'code': stage + '_check_failed'})
    return result


def main(argv=None):
    parser = Parser(description=__doc__)
    parser.add_argument('command', choices=['doctor'])
    parser.add_argument('--config', type=Path, default=ROOT / 'configs/local-hermes.json')
    try:
        args = parser.parse_args(argv)
    except ValueError:
        result = report()
        result['checks'].append({'name': 'arguments', 'status': 'fail', 'code': 'invalid_arguments'})
    else:
        result = doctor(args.config)
    print(json.dumps(result, sort_keys=True))
    return 0 if result['status'] == 'pass' else 1


if __name__ == '__main__':
    raise SystemExit(main())
