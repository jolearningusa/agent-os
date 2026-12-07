"""Inventory protocol, validation gate and content-free result regressions."""

import contextlib
import io
import json
import unittest
from unittest.mock import patch

from scripts import harness_cli as cli
from harness_model_check import MAX_RESPONSE_BYTES


class ModelCheckTests(unittest.TestCase):
    def run_cli(self, expected_exit, *args):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(cli.main(['model-check', *args]), expected_exit)
        result = json.loads(output.getvalue())
        self.assertNotIn('private-sentinel', output.getvalue())
        self.assertFalse(result['runtime_started'])
        self.assertEqual(result['model_calls'], 0)
        return result['checks'][-1]

    @patch('harness_model_check.http.client.HTTPConnection')
    def test_inventory(self, connect):
        connection = connect.return_value
        response = connection.getresponse.return_value.__enter__.return_value
        locked = cli.read_json(cli.ROOT / 'harness.lock.json')['model']
        match = {'name': locked['name'], 'digest': locked['manifest_sha256']}
        cases = [
            (200, [match], None),
            (200, [], 'model_missing'),
            (200, [{**match, 'digest': 'private-sentinel'}], 'model_digest_mismatch'),
            (200, [match, match], 'invalid_inventory'),
            (200, [None], 'invalid_inventory'),
            (200, b'private-sentinel', 'invalid_inventory'),
            (200, b' ' * (MAX_RESPONSE_BYTES + 1), 'inventory_too_large'),
            (302, [match], 'unexpected_http_status'),
        ]
        for status, models, code in cases:
            with self.subTest(status=status, code=code):
                connect.reset_mock()
                response.status = status
                response.read.return_value = (
                    models if isinstance(models, bytes) else json.dumps({'models': models}).encode()
                )
                check = self.run_cli(int(code is not None))
                self.assertEqual(check.get('code'), code)
                connect.assert_called_once_with('127.0.0.1', 11434, timeout=3)
                connection.request.assert_called_once_with('GET', '/api/tags')
                connection.close.assert_called_once_with()
                if status != 200:
                    response.read.assert_not_called()

    @patch('harness_model_check.http.client.HTTPConnection')
    def test_connection_errors(self, connect):
        for error, code in ((ConnectionRefusedError, 'service_unavailable'),
                            (TimeoutError, 'service_timeout')):
            with self.subTest(code=code):
                connect.return_value.request.side_effect = error('private-sentinel')
                self.assertEqual(self.run_cli(1)['code'], code)

    @patch('harness_model_check.http.client.HTTPConnection')
    def test_mock_preset_never_contacts_ollama(self, connect):
        check = self.run_cli(1, '--config', str(cli.ROOT / 'configs/local-hermes.json'))
        self.assertEqual(check['code'], 'invalid_ollama_config')
        connect.assert_not_called()
