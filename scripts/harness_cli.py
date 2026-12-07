"""Project CLI: read-only input audit or offline environment installation; no Agent startup."""

import argparse
import hashlib
import json
import os
import platform
import signal
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))


def report(command='doctor'):
    return {'schema_version': 1, 'command': command, 'status': 'fail',
            'scope': {'install': 'offline-install', 'startup-check': 'synthetic-startup-check',
                      'doctor': 'offline-input-audit'}[command],
            'checks': [], 'runtime_started': False, 'model_calls': 0}


try:
    from check_harness_config import read_json, validate
    from check_hermes_sandbox import SUPPORT, SUPPORT_SHA256
    from check_probe_runtime import audit_source
    from probe_dependencies import verify, wheel_index
except (ImportError, SystemExit):
    failure = report(sys.argv[1] if sys.argv[1:2] in (['install'], ['startup-check']) else 'doctor')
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
    argv = sys.argv[1:] if argv is None else argv
    parser = Parser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True, parser_class=Parser)
    for name in ['doctor', 'install', 'startup-check']:
        command = commands.add_parser(name)
        if name != 'startup-check':
            command.add_argument('--config', type=Path, default=ROOT / 'configs/local-hermes.json')
        if name != 'doctor':
            command.add_argument('--instance', required=True)
    try:
        args = parser.parse_args(argv)
    except ValueError:
        result = report(argv[0] if argv[:1] in (['install'], ['startup-check']) else 'doctor')
        result['checks'].append({'name': 'arguments', 'status': 'fail', 'code': 'invalid_arguments'})
    else:
        try:
            if args.command == 'doctor':
                result = doctor(args.config)
            elif args.command == 'install':
                from harness_install import install
                result = install(args.config, args.instance, doctor)
            else:
                from harness_startup import startup_check
                result = startup_check(args.instance, doctor, report(args.command))
        except KeyboardInterrupt:
            result = report(args.command)
            result.update(code='interrupted', interrupted=True)
    print(json.dumps(result, sort_keys=True))
    return 130 if result.get('interrupted') else (0 if result['status'] == 'pass' else 1)


if __name__ == '__main__':
    def interrupted(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupted)
    raise SystemExit(main())
