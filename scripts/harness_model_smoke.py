"""Run the isolated single-turn worker and publish only validated counters."""

import contextlib
import io
import os
import subprocess

from check_hermes_sandbox import main as sandbox_probe
from probe_mock_protocol import strict_json

from hermes_ollama_worker import FAILURE_CODES, OUTPUT_LIMIT


def model_smoke(config, result):
    result.update(model_calls=None, runtime_started=None)
    previous_mask = os.umask(0o077)
    try:
        with contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
            exit_code = sandbox_probe([], ollama_config=config)
        if exit_code:
            raise ValueError('probe failed')
        observed = strict_json(output.getvalue())
        calls, started = observed['model_calls'], observed['runtime_started']
        if (type(calls) is not int or calls not in (0, 1) or type(started) is not bool
                or (calls and not started)):
            raise ValueError('invalid worker counters')
        if observed['status'] == 'pass':
            tokens_in, tokens_out = observed['input_tokens'], observed['output_tokens']
            if (calls != 1 or type(tokens_in) is not int or tokens_in < 1
                    or type(tokens_out) is not int or not 1 <= tokens_out <= OUTPUT_LIMIT):
                raise ValueError('invalid worker success')
            result.update(status='pass', input_tokens=tokens_in, output_tokens=tokens_out)
            result['checks'].append({'name': 'single_turn', 'status': 'pass'})
        else:
            code = observed.get('code')
            if not isinstance(code, str) or code not in FAILURE_CODES:
                code = 'single_turn_failed'
            result['checks'].append({'name': 'single_turn', 'status': 'fail', 'code': code})
        result.update(model_calls=calls, runtime_started=started)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        result['checks'].append({'name': 'single_turn', 'status': 'fail', 'code': 'smoke_probe_incomplete'})
    finally:
        os.umask(previous_mask)
    return result
