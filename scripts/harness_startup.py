"""Validate an installed instance and run the bounded synthetic startup probe."""

import contextlib
import io
import json
import os
import subprocess

from check_harness_config import read_json
from check_hermes_sandbox import main as probe
from harness_install import ROOT, canonical_hash, instance_path, verify_install_files


def startup_check(instance_id, doctor, result):
    stage = 'install_receipt'
    try:
        instance = instance_path(instance_id, existing=True)
        receipt = read_json(instance / 'install-receipt.json')
        config_path = instance / 'effective-config.json'
        if (receipt.get('schema_version'), receipt.get('state'), receipt.get('instance_id')) != (
                1, 'installed', instance_id):
            raise ValueError('invalid_receipt')
        stage = 'input_audit'
        audit = doctor(config_path)
        if (audit['status'] != 'pass' or audit['source_commit'] != receipt.get('source_commit')
                or audit['config_sha256'] != receipt.get('config_sha256')
                or audit['config_sha256'] != canonical_hash(read_json(ROOT / 'configs/local-hermes.json'))):
            raise ValueError('invalid_startup_config')
        stage = 'install_integrity'
        version = read_json(ROOT / 'configs/probe-runtime-macos-arm64.json')['python']['version']
        python = ROOT / f'.local/harness-lab/probe/python/cpython-{version}-macos-aarch64-none/bin/python3.14'
        verify_install_files(instance, python, receipt)
        stage = 'startup_probe'
        previous_mask = os.umask(0o077)
        try:
            with contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
                code = probe(['--mock-session'])
        finally:
            os.umask(previous_mask)
        if code:
            raise ValueError('probe_failed')
        observed = json.loads(output.getvalue())
        if (observed.get('fixture_checks_passed') is not True or observed.get('real_model_calls') != 0
                or observed.get('model_calls') != 3):
            raise ValueError('unexpected_probe_result')
        result.update(status='pass', probe_completed=True, mock_requests=3)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        result['checks'].append({'name': stage, 'status': 'fail', 'code': stage + '_failed'})
    return result
