"""Run the isolated conversation worker and publish only validated counters."""

import contextlib
import io
import os
import subprocess

from check_hermes_sandbox import main as sandbox_probe
from probe_mock_protocol import strict_json

from hermes_ollama_worker import FAILURE_CODES, OUTPUT_LIMIT


def model_smoke(config, result, *, turns=1, stream=False, tool=False):
    check_name = 'stream' if stream else ('two_turns' if turns == 2 else 'single_turn')
    if tool:
        check_name, turns = 'tool_loop', 2
    result.update(model_calls=None, runtime_started=None)
    previous_mask = os.umask(0o077)
    try:
        with contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
            exit_code = sandbox_probe([], ollama_config=config, ollama_turns=turns, ollama_stream=stream, ollama_tool=tool)
        if exit_code:
            raise ValueError('probe failed')
        observed = strict_json(output.getvalue())
        calls, started = observed['model_calls'], observed['runtime_started']
        if (type(calls) is not int or not 0 <= calls <= turns or type(started) is not bool
                or (calls and not started)):
            raise ValueError('invalid worker counters')
        if observed['status'] == 'pass':
            tokens_in, tokens_out = observed['input_tokens'], observed['output_tokens']
            if (calls != turns or type(tokens_in) is not int or tokens_in < 1
                    or type(tokens_out) is not int or not 1 <= tokens_out <= OUTPUT_LIMIT * turns):
                raise ValueError('invalid worker success')
            result.update(status='pass', input_tokens=tokens_in, output_tokens=tokens_out)
            result['checks'].append({'name': check_name, 'status': 'pass'})
        else:
            code = observed.get('code')
            if not isinstance(code, str) or code not in FAILURE_CODES:
                code = f'{check_name}_failed'
            result['checks'].append({'name': check_name, 'status': 'fail', 'code': code})
        result.update(model_calls=calls, runtime_started=started)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        result['checks'].append({'name': check_name, 'status': 'fail', 'code': 'smoke_probe_incomplete'})
    finally:
        os.umask(previous_mask)
    return result
