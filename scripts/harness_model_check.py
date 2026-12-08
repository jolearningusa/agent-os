"""Verify the locked model against a local Ollama inventory without inference."""

import http.client
import json

from check_harness_config import finite_float, read_json, reject_constant, unique_object, validate

MAX_RESPONSE_BYTES = 1024 * 1024
SOCKET_TIMEOUT_SECONDS = 3


def inventory_check(inference, locked_model):
    connection = http.client.HTTPConnection(inference['host'], inference['port'],
                                           timeout=SOCKET_TIMEOUT_SECONDS)
    try:
        connection.request('GET', '/api/tags')
        with connection.getresponse() as response:
            if response.status != 200:
                return 'unexpected_http_status'
            body = response.read(MAX_RESPONSE_BYTES + 1)
    except TimeoutError:
        return 'service_timeout'
    except OSError:
        return 'service_unavailable'
    except (http.client.HTTPException, ValueError):
        return 'invalid_inventory'
    finally:
        connection.close()
    if len(body) > MAX_RESPONSE_BYTES:
        return 'inventory_too_large'
    try:
        models = json.loads(body.decode('utf-8'), object_pairs_hook=unique_object,
                            parse_constant=reject_constant, parse_float=finite_float)['models']
        if not isinstance(models, list) or any(
            not isinstance(model, dict) or not isinstance(model.get('name'), str)
            for model in models
        ):
            return 'invalid_inventory'
    except (ValueError, KeyError, TypeError, RecursionError):
        return 'invalid_inventory'

    matches = [model for model in models if model['name'] == locked_model['name']]
    if not matches:
        return 'model_missing'
    if len(matches) != 1 or not isinstance(matches[0].get('digest'), str):
        return 'invalid_inventory'
    if matches[0]['digest'] != locked_model['manifest_sha256']:
        return 'model_digest_mismatch'
    return None


def model_check(config_path, lock_path, result, *, smoke=None):
    try:
        config, lock = read_json(config_path), read_json(lock_path)
        valid = not validate(config, lock) and config['inference']['mode'] == 'ollama'
    except (OSError, ValueError, RecursionError):
        valid = False
    if not valid:
        result['checks'].append({'name': 'config', 'status': 'fail', 'code': 'invalid_ollama_config'})
        return result

    result['checks'].append({'name': 'config', 'status': 'pass'})
    code = inventory_check(config['inference'], lock['model'])
    if code is None:
        result['checks'].append({'name': 'inventory', 'status': 'pass'})
        if smoke is not None:
            return smoke(config, result)
        result['status'] = 'pass'
    else:
        result['checks'].append({'name': 'inventory', 'status': 'fail', 'code': code})
    return result
