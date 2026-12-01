"""Exercise the real HTTP handler in memory: no sockets, installs or harness imports."""

import copy
import importlib.util
import io
import json
import logging
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('mock_protocol', ROOT / 'scripts/probe_mock_protocol.py')
protocol = importlib.util.module_from_spec(spec)
spec.loader.exec_module(protocol)


class MockProtocolTests(unittest.TestCase):
    def make_handler(self, *, token='synthetic-capability', call='call-1', body=None, limit=4):
        listener = Mock()
        listener.getsockname.return_value = ('127.0.0.1', 18080)
        with patch.object(protocol, 'HTTPServer') as factory:
            state = protocol.FixtureServer(listener, 'synthetic-capability', max_calls=limit)
            handler_type = factory.call_args.args[1]
        handler = object.__new__(handler_type)
        raw = json.dumps(body or {'model': 'fixture-hermes', 'messages': [{'role': 'user', 'content': 'synthetic'}]}).encode()
        handler.headers = {'X-AgentOS-Probe': token, 'X-AgentOS-Call': call, 'Content-Length': str(len(raw))}
        handler.path = '/v1/chat/completions'
        handler.connection = Mock()
        handler.rfile = io.BytesIO(raw)
        handler.reply = Mock()
        return state, handler

    def test_real_handler_accepts_authorized_fixture(self):
        state, handler = self.make_handler()
        handler.do_POST()
        self.assertEqual(handler.reply.call_args.args[0], 200)
        self.assertEqual(state.records[0]['call_id'], 'call-1')
        message = handler.reply.call_args.args[1]['choices'][0]['message']
        self.assertEqual(message['tool_calls'][0]['function']['name'], protocol.SCHEMA['name'])

    def test_auth_order_shape_and_size_fail_closed_without_echo(self):
        for field, value in [('token', 'wrong'), ('call', 'call-2'),
                             ('body', {'model': 'other', 'messages': ['synthetic']})]:
            with self.subTest(field=field):
                state, handler = self.make_handler(**{field: value})
                handler.do_POST()
                self.assertEqual(handler.reply.call_args.args[0], 400)
                self.assertEqual(state.records, [])
                self.assertTrue(state.errors)
        for length in ['0', '-1', str(1024 * 1024 + 1), 'invalid']:
            state, handler = self.make_handler()
            handler.headers['Content-Length'] = length
            handler.do_POST()
            self.assertEqual(handler.reply.call_args.args[0], 400)
            self.assertEqual(state.records, [])
        state, handler = self.make_handler()
        handler.rfile = io.BytesIO(b'{"synthetic-private-sentinel":')
        handler.do_POST()
        self.assertEqual(handler.reply.call_args.args[0], 400)
        self.assertNotIn('synthetic-private-sentinel', str(handler.reply.call_args))

    def test_budget_and_duplicate_call_do_not_append(self):
        state, handler = self.make_handler(limit=1)
        handler.do_POST()
        handler.rfile.seek(0)
        handler.headers['X-AgentOS-Call'] = 'call-2'
        handler.do_POST()
        self.assertEqual(handler.reply.call_args.args[0], 400)
        self.assertEqual(len(state.records), 1)

    def test_metadata_routes_are_exact_bounded_and_separate(self):
        state, handler = self.make_handler()
        for path in sorted(protocol.METADATA_PATHS):
            handler.path = path
            handler.do_GET()
            self.assertEqual(handler.reply.call_args.args[0], 200 if path == '/v1/models' else 404)
        self.assertEqual(state.records, [])
        self.assertEqual(state.errors, [])
        for path in ['/unknown', '/v1/models?extra=1', '/api/show']:
            handler.path = path
            handler.do_GET()
            self.assertEqual(handler.reply.call_args.args[0], 400)
        state.metadata_requests = 16
        handler.path = '/v1/models'
        handler.do_GET()
        self.assertEqual(handler.reply.call_args.args[0], 400)
        self.assertEqual(state.metadata_requests, 16)

    def test_log_factory_strips_body_exception_path_and_arguments(self):
        record = protocol.content_free_log_record('private-sentinel', logging.ERROR, 'private-sentinel', 9,
                    'private-sentinel %s', ('private-sentinel',), (ValueError, ValueError('private-sentinel'), None),
                    func='private-sentinel', sinfo='private-sentinel')
        formatted = logging.Formatter('%(name)s %(levelname)s %(message)s %(pathname)s %(funcName)s').format(record)
        self.assertNotIn('private-sentinel', formatted)
        self.assertEqual(record.levelno, logging.ERROR)
        self.assertEqual(record.getMessage(), 'Harness diagnostic')
        self.assertIsNone(record.exc_info)
        self.assertIsNone(record.stack_info)

    def test_body_audit_directory_error_is_not_silently_skipped(self):
        def inaccessible(*args, **kwargs):
            kwargs['onerror'](PermissionError('private-sentinel'))
            return iter(())
        with patch.object(protocol.os, 'walk', side_effect=inaccessible):
            with self.assertRaisesRegex(ValueError, '^body audit inaccessible directory$'):
                protocol.assert_no_body_files(Path('/synthetic'))

    def test_body_audit_detects_split_marker_and_ignores_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = root / 'data'
            data.mkdir()
            (root / 'outside').write_text(protocol.PROMPT)
            (data / 'link').symlink_to(root / 'outside')
            (data / 'safe').write_text('content-free metadata')
            self.assertEqual(protocol.assert_no_body_files(data)['files_checked'], 1)
            (data / 'leak').write_bytes(b'x' * 65530 + b'FIXTURE_PROOF')
            with self.assertRaisesRegex(ValueError, '^fixture body persisted: other$'):
                protocol.assert_no_body_files(data)

    def test_strict_json_rejects_duplicates_nonfinite_and_overflow(self):
        for raw in ['{"x":1,"x":2}', '{"x":NaN}', '{"x":1e999}']:
            with self.assertRaises(ValueError):
                protocol.strict_json(raw)

    def test_tool_authorization_is_exact(self):
        protocol.authorize_tool('fixture_lookup', copy.deepcopy(protocol.ARGS))
        for name, args in [('terminal', protocol.ARGS), ('fixture_lookup', {}),
                           ('fixture_lookup', {**protocol.ARGS, 'command': 'synthetic'}),
                           ('fixture_lookup', {'proof_id': 'other'})]:
            with self.assertRaises(ValueError):
                protocol.authorize_tool(name, args)

    def test_transport_headers_are_not_body_and_extra_body_is_merged(self):
        actual = protocol.body_from_kwargs({'model': 'fixture-hermes', 'messages': [],
                 'extra_headers': {'secret': 'synthetic-capability'}, 'timeout': 5,
                 'extra_body': {'temperature': 0}})
        self.assertEqual(actual, {'model': 'fixture-hermes', 'messages': [], 'temperature': 0})
        self.assertNotIn('synthetic-capability', json.dumps(actual))

    def test_receiver_mutation_missing_or_duplicate_correlation_fails(self):
        state = object.__new__(protocol.FixtureServer)
        state.errors = []
        state.records = [{'call_id': f'call-{i}', 'body': {'synthetic': i}} for i in range(1, 4)]
        observed = [{'call_id': r['call_id'], 'wire_hash': protocol.fingerprint(r['body']), 'prepared_hash': protocol.fingerprint(r['body'])}
                    for r in state.records]
        state.validate(observed)
        for mutate in ['body', 'missing', 'id', 'prepared']:
            records = copy.deepcopy(state.records)
            bad = copy.deepcopy(observed)
            if mutate == 'body':
                state.records[0]['body']['synthetic'] = 99
            elif mutate == 'missing':
                bad.pop()
            elif mutate == 'prepared':
                bad[0]['prepared_hash'] = 'changed'
            else:
                bad[1]['call_id'] = bad[0]['call_id']
            with self.assertRaises(ValueError):
                state.validate(bad)
            state.records = records


if __name__ == '__main__':
    unittest.main()
