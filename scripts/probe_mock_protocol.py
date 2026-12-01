"""Strict, bounded local fixture protocol. Bodies remain in memory only."""

import hashlib
import hmac
import json
import math
import logging
import os
from pathlib import Path
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

PROMPT = 'Use fixture_lookup for synthetic-proof-1 and report its value.'
SYSTEM = 'This is a synthetic harness test. Use only the provided fixture tool.'
ARGS = {'proof_id': 'synthetic-proof-1'}
PROOF = {'proof_id': 'synthetic-proof-1', 'value': 42, 'marker': 'FIXTURE_PROOF'}
SCHEMA = {'name': 'fixture_lookup', 'description': 'Read a fixed synthetic proof; no side effects.',
          'parameters': {'type': 'object', 'properties': {'proof_id': {'type': 'string', 'enum': ['synthetic-proof-1']}},
                         'required': ['proof_id'], 'additionalProperties': False}}
FINAL = 'FIXTURE_FINAL: the synthetic proof value is 42.'
METADATA_PATHS = frozenset({'/v1/models', '/api/v1/models', '/api/tags', '/v1/props', '/props', '/version'})

SUMMARY = 'FIXTURE_SUMMARY: The synthetic session requested a fixed proof. Its id is synthetic-proof-1 and value is 42. ' * 12


def strict_json(text):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError('duplicate key')
            result[key] = value
        return result
    def number(value):
        result = float(value)
        if not math.isfinite(result):
            raise ValueError('non-finite number')
        return result
    def constant(_):
        raise ValueError('non-standard number')
    return json.loads(text, object_pairs_hook=pairs, parse_float=number, parse_constant=constant)


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'),
                                     ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def authorize_tool(name, arguments):
    if name != SCHEMA['name'] or type(arguments) is not dict or arguments != ARGS:
        raise ValueError('fixture tool authorization denied')


def body_from_kwargs(kwargs):
    body = {key: value for key, value in kwargs.items()
            if key not in {'extra_headers', 'extra_query', 'extra_body', 'timeout'}
            and type(value).__name__ not in {'NotGiven', 'Omit'}}
    extra = kwargs.get('extra_body')
    if extra is not None and type(extra).__name__ not in {'NotGiven', 'Omit'}:
        if not isinstance(extra, dict):
            raise ValueError('invalid extra body')
        body.update(extra)
    return strict_json(json.dumps(body))


def content_free_log_record(name, level, pathname, lineno, msg, args, exc_info, func=None, sinfo=None, **kwargs):
    """Strip untrusted content before any asynchronous or file handler sees a record."""
    return logging.LogRecord('agentos.harness', level, '', 0, 'Harness diagnostic', (), None)


def assert_no_body_files(root):
    """Bounded streaming audit; never follow symlinks or emit paths/content."""
    markers = [value.encode() for value in (PROMPT, SYSTEM, 'FIXTURE_PROOF', 'FIXTURE_FINAL', 'FIXTURE_SUMMARY')]
    overlap = max(map(len, markers)) - 1
    count, total = 0, 0
    def inaccessible(_):
        raise ValueError('body audit inaccessible directory')
    for directory, directories, files in os.walk(root, followlinks=False, onerror=inaccessible):
        base = Path(directory)
        directories[:] = [name for name in directories if not (base / name).is_symlink()]
        for name in files:
            path = base / name
            if path.is_symlink():
                continue
            count += 1
            if count > 1024 or not path.is_file():
                raise ValueError('body audit unsupported file or budget')
            tail = b''
            with path.open('rb') as stream:
                while chunk := stream.read(65536):
                    total += len(chunk)
                    if total > 32 * 1024 * 1024:
                        raise ValueError('body audit size budget')
                    data = tail + chunk
                    if any(marker in data for marker in markers):
                        suffix = path.suffix if path.suffix in {'.json', '.jsonl', '.log', '.db', '.sqlite', '.md', '.txt'} else 'other'
                        raise ValueError('fixture body persisted: ' + suffix)
                    tail = data[-overlap:]
    return {'files_checked': count, 'bytes_checked': total}


class FixtureServer:
    def __init__(self, listener, token, model='fixture-hermes', max_calls=4):
        self.token, self.model, self.max_calls = token, model, max_calls
        self.records, self.errors, self.metadata_requests = [], [], 0
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, code, value):
                encoded = json.dumps(value).encode()
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def do_GET(self):
                if self.path not in METADATA_PATHS or owner.metadata_requests >= 16:
                    owner.errors.append('metadata_request_rejected')
                    self.reply(400, {'error': 'metadata request rejected'})
                    return
                owner.metadata_requests += 1
                if self.path == '/v1/models':
                    self.reply(200, {'data': [{'id': owner.model, 'context_length': 64000}]})
                else:
                    self.reply(404, {'error': 'provider metadata unavailable'})

            def do_POST(self):
                try:
                    self.connection.settimeout(2)
                    if self.path != '/v1/chat/completions':
                        raise ValueError('endpoint')
                    if not hmac.compare_digest(self.headers.get('X-AgentOS-Probe', ''), owner.token):
                        raise ValueError('authorization')
                    length = int(self.headers.get('Content-Length', '0'))
                    if not 0 < length <= 1024 * 1024:
                        raise ValueError('body_size')
                    body = strict_json(self.rfile.read(length))
                    if not isinstance(body, dict) or body.get('model') != owner.model or not body.get('messages'):
                        raise ValueError('shape')
                    call_id = self.headers.get('X-AgentOS-Call', '')
                    if call_id != f'call-{len(owner.records) + 1}' or len(owner.records) >= owner.max_calls:
                        raise ValueError('call_budget_or_order')
                    owner.records.append({'call_id': call_id, 'body': body})
                    index = len(owner.records)
                    message = {'role': 'assistant', 'content': FINAL if index == 2 else SUMMARY}
                    reason = 'stop'
                    if index == 1:
                        message = {'role': 'assistant', 'content': None, 'tool_calls': [
                            {'id': 'fixture-tool-1', 'type': 'function', 'function': {
                                'name': SCHEMA['name'], 'arguments': json.dumps(ARGS)}}]}
                        reason = 'tool_calls'
                    response = {'id': f'fixture-{index}', 'object': 'chat.completion', 'created': 0,
                                'model': owner.model, 'choices': [{'index': 0, 'message': message, 'finish_reason': reason}],
                                'usage': {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0}}
                    if not body.get('stream'):
                        self.reply(200, response)
                    else:
                        self.send_response(200)
                        self.send_header('Content-Type', 'text/event-stream')
                        self.end_headers()
                        chunk = {'id': response['id'], 'object': 'chat.completion.chunk', 'created': 0,
                                 'model': owner.model, 'choices': [{'index': 0, 'delta': message, 'finish_reason': None}]}
                        self.wfile.write(('data: ' + json.dumps(chunk) + '\n\n').encode())
                        chunk['choices'] = [{'index': 0, 'delta': {}, 'finish_reason': reason}]
                        self.wfile.write(('data: ' + json.dumps(chunk) + '\n\ndata: [DONE]\n\n').encode())
                        self.wfile.flush()
                        self.close_connection = True
                except (ValueError, OSError, TypeError, UnicodeError):
                    owner.errors.append('request_rejected')
                    self.reply(400, {'error': 'fixture request rejected'})

        self.server = HTTPServer(listener.getsockname(), Handler, bind_and_activate=False)
        self.server.socket.close()
        self.server.socket = listener
        self.server.server_address = listener.getsockname()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.thread.join(timeout=3)

    def validate(self, observed):
        if self.errors or len(self.records) != 3 or len(observed) != 3:
            raise ValueError('incomplete or rejected model trace')
        for record, client in zip(self.records, observed):
            if record['call_id'] != client['call_id'] or fingerprint(record['body']) != client['wire_hash'] or client['prepared_hash'] != client['wire_hash']:
                raise ValueError('receiver trace differs')
