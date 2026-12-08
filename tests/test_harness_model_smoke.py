"""Verify the preflight gate, wire constraints and content-free reporting."""

import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))

import harness_cli as cli
from hermes_ollama_worker import FOLLOW_UP, OUTPUT_LIMIT, PROMPT, URL, request_allowed, run, stream_reply, usage_counts


class ModelSmokeTests(unittest.TestCase):
    def run_cli(self, expected_exit, *args):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(cli.main(['model-smoke', *args]), expected_exit)
        self.assertNotIn('private-sentinel', output.getvalue())
        return json.loads(output.getvalue())

    @patch('harness_model_smoke.sandbox_probe')
    @patch('harness_model_check.inventory_check', return_value='model_digest_mismatch')
    def test_inventory_mismatch_skips_worker(self, inventory, probe):
        report = self.run_cli(1)
        self.assertEqual(report['checks'][-1]['code'], 'model_digest_mismatch')
        self.assertEqual(report['model_calls'], 0)
        probe.assert_not_called()

    @patch('harness_model_smoke.sandbox_probe')
    @patch('harness_model_check.inventory_check', return_value=None)
    def test_worker_failure_accounting(self, inventory, probe):
        def worker(_, **kwargs):
            print(json.dumps({'status': 'fail', 'model_calls': 1,
                              'runtime_started': True, 'raw': 'private-sentinel'}))
            return 0

        probe.side_effect = worker
        report = self.run_cli(1)
        self.assertEqual(report['model_calls'], 1)
        self.assertEqual(report['checks'][-1]['code'], 'single_turn_failed')

        probe.side_effect = None
        probe.return_value = 1
        report = self.run_cli(1)
        self.assertIsNone(report['model_calls'])
        self.assertEqual(report['checks'][-1]['code'], 'smoke_probe_incomplete')

    @patch('harness_model_smoke.sandbox_probe')
    @patch('harness_model_check.inventory_check', return_value=None)
    def test_worker_success_counters(self, inventory, probe):
        def worker(_, **kwargs):
            self.assertEqual(kwargs['ollama_config']['inference']['port'], 11434)
            print(json.dumps({'status': 'pass', 'model_calls': 1, 'runtime_started': True,
                              'input_tokens': 653, 'output_tokens': 2, 'raw': 'private-sentinel'}))
            return 0

        probe.side_effect = worker
        report = self.run_cli(0)
        self.assertEqual((report['input_tokens'], report['output_tokens']), (653, 2))
        self.assertEqual(report['checks'][-1]['status'], 'pass')

    @patch('harness_model_smoke.sandbox_probe')
    @patch('harness_model_check.inventory_check', return_value=None)
    def test_two_turn_command_requires_two_calls(self, inventory, probe):
        for calls in (1, 2):
            def worker(_, **kwargs):
                self.assertEqual(kwargs['ollama_turns'], 2)
                print(json.dumps({'status': 'pass', 'runtime_started': True,
                                  'model_calls': calls, 'input_tokens': 80, 'output_tokens': 4}))
                return 0

            probe.side_effect = worker
            report = self.run_cli(1 if calls == 1 else 0, '--two-turns')
            self.assertEqual(report['scope'], 'hermes-ollama-two-turns')
            self.assertEqual(report['checks'][-1]['name'], 'two_turns')

    @patch('harness_model_smoke.sandbox_probe')
    @patch('harness_model_check.inventory_check', return_value=None)
    def test_stream_command_selects_single_turn_stream_worker(self, inventory, probe):
        def worker(_, **kwargs):
            self.assertTrue(kwargs['ollama_stream'])
            self.assertEqual(kwargs['ollama_turns'], 1)
            print(json.dumps({'status': 'pass', 'runtime_started': True,
                              'model_calls': 1, 'input_tokens': 14, 'output_tokens': 2}))
            return 0

        probe.side_effect = worker
        report = self.run_cli(0, '--stream')
        self.assertEqual(report['scope'], 'hermes-ollama-stream')
        self.assertEqual(report['checks'][-1], {'name': 'stream', 'status': 'pass'})

    @patch('harness_model_check.inventory_check')
    def test_stream_and_two_turns_are_mutually_exclusive(self, inventory):
        report = self.run_cli(1, '--stream', '--two-turns')
        self.assertEqual(report['checks'][-1]['code'], 'invalid_arguments')
        inventory.assert_not_called()

    @patch('harness_model_smoke.sandbox_probe')
    @patch('harness_model_check.inventory_check', return_value=None)
    def test_tool_command_reports_tool_loop(self, inventory, probe):
        def worker(_, **kwargs):
            self.assertTrue(kwargs['ollama_tool'])
            print(json.dumps({'status': 'pass', 'runtime_started': True,
                              'model_calls': 2, 'input_tokens': 24, 'output_tokens': 4}))
            return 0

        probe.side_effect = worker
        report = self.run_cli(0, '--tool')
        self.assertEqual(report['scope'], 'hermes-ollama-tool')
        self.assertEqual(report['checks'][-1], {'name': 'tool_loop', 'status': 'pass'})
        self.run_cli(1, '--tool', '--stream')

    def test_wire_policy(self):
        body = {'model': 'fixture', 'messages': [{'role': 'user', 'content': PROMPT}],
                'reasoning_effort': 'none', 'max_tokens': OUTPUT_LIMIT}
        request = SimpleNamespace(method='POST', url=URL, content=json.dumps(body))
        self.assertTrue(request_allowed(request, 'fixture', 0))
        self.assertFalse(request_allowed(request, 'fixture', 1))
        self.assertFalse(request_allowed(request, 'wrong-model', 0))
        for field, value in [('stream', True), ('tools', [{'type': 'function'}]),
                             ('reasoning_effort', 'low'), ('max_tokens', 33),
                             ('messages', [{'role': 'user', 'content': 'private-sentinel'}])]:
            with self.subTest(field=field):
                request.content = json.dumps({**body, field: value})
                self.assertFalse(request_allowed(request, 'fixture', 0))
        request.content = json.dumps(body)
        request.url = 'http://127.0.0.1:11435/v1/chat/completions'
        self.assertFalse(request_allowed(request, 'fixture', 0))

    def test_worker_requires_both_echoes_to_match(self):
        request = SimpleNamespace(method='POST', url=URL, content=json.dumps({
            'model': 'fixture', 'messages': [{'role': 'user', 'content': PROMPT}],
            'reasoning_effort': 'none', 'max_tokens': OUTPUT_LIMIT,
        }))

        for raw, final, code in [('5', '4', 'answer_mismatch'),
                                 ('4', '5', 'hermes_answer_mismatch'),
                                 ('4', '4', None)]:
            with self.subTest(raw=raw, final=final):
                response = SimpleNamespace(
                    raise_for_status=lambda: None, read=lambda: None,
                    json=lambda: {'choices': [{'finish_reason': 'stop', 'message': {'content': raw}}],
                                  'usage': {'prompt_tokens': 12, 'completion_tokens': 2, 'total_tokens': 14}},
                )

                class Client:
                    def send(self, request, **kwargs):
                        return response

                class Agent:
                    def __init__(self, **kwargs):
                        pass

                    def run_conversation(self, *args, **kwargs):
                        Client().send(request)
                        return {'final_response': final}

                    def close(self):
                        pass

                modules = {'httpx': SimpleNamespace(Client=Client),
                           'run_agent': SimpleNamespace(AIAgent=Agent)}
                with patch.dict(sys.modules, modules), patch.object(sys, 'path', sys.path.copy()):
                    result = run({'source': 'fixture', 'model': 'fixture', 'work': 'fixture'})
                self.assertEqual(result['status'], 'pass' if code is None else 'fail')
                self.assertEqual(result.get('code'), code)
                self.assertEqual(result['model_calls'], 1)

    def test_two_turn_worker_requires_ordered_history_on_wire(self):
        for turns, corrupt, close_failed in ((2, False, False), (2, True, False),
                                             (1, False, True), (2, False, True)):
            with self.subTest(turns=turns, corrupt=corrupt, close_failed=close_failed):
                dispatched = []

                class Client:
                    def send(self, request, **kwargs):
                        dispatched.append(json.loads(request.content)['messages'])
                        return SimpleNamespace(
                            raise_for_status=lambda: None, read=lambda: None,
                            json=lambda: {'choices': [{'finish_reason': 'stop', 'message': {'content': '4'}}],
                                          'usage': {'prompt_tokens': 12, 'completion_tokens': 2, 'total_tokens': 14}},
                        )

                class Agent:
                    def __init__(self, **kwargs):
                        pass

                    def run_conversation(self, prompt, *, conversation_history, **kwargs):
                        messages = [*conversation_history, {'role': 'user', 'content': prompt}]
                        wire = messages[1:] if corrupt and prompt == FOLLOW_UP else messages
                        request = SimpleNamespace(method='POST', url=URL, content=json.dumps({
                            'model': 'fixture', 'messages': wire,
                            'reasoning_effort': 'none', 'max_tokens': OUTPUT_LIMIT,
                        }))
                        Client().send(request)
                        return {'final_response': '4', 'messages': [*messages, {'role': 'assistant', 'content': '4'}]}

                    def close(self):
                        if close_failed:
                            raise OSError('private-sentinel')

                modules = {'httpx': SimpleNamespace(Client=Client),
                           'run_agent': SimpleNamespace(AIAgent=Agent)}
                with patch.dict(sys.modules, modules), patch.object(sys, 'path', sys.path.copy()):
                    result = run({'source': 'fixture', 'model': 'fixture', 'work': 'fixture', 'turns': turns})
                self.assertEqual(result['model_calls'], len(dispatched))
                if corrupt:
                    self.assertEqual(result['code'], 'history_mismatch')
                    self.assertEqual(len(dispatched), 1)
                elif close_failed:
                    self.assertEqual(result, {'status': 'fail', 'code': 'worker_failed',
                                              'runtime_started': True, 'model_calls': turns})
                else:
                    self.assertEqual(result['status'], 'pass')
                    self.assertEqual(result['output_tokens'], 4)
                    self.assertEqual(dispatched[1], [
                        *dispatched[0], {'role': 'assistant', 'content': '4'},
                        {'role': 'user', 'content': FOLLOW_UP},
                    ])

    def test_stream_frames_require_clean_end_and_usage(self):
        def frame(choices, **fields):
            return b'data: ' + json.dumps({'choices': choices, **fields}).encode() + b'\n\n'

        first = frame([{'index': 0, 'delta': {'content': '4'}, 'finish_reason': None}])
        stop = frame([{'index': 0, 'delta': {}, 'finish_reason': 'stop'}])
        usage = frame([], usage={'prompt_tokens': 12, 'completion_tokens': 2, 'total_tokens': 14})
        done = b'data: [DONE]\n\n'
        reply = stream_reply(first + stop + usage + done)
        self.assertEqual(reply['choices'][0]['message']['content'], '4')
        self.assertEqual(usage_counts(reply), {'input_tokens': 12, 'output_tokens': 2})
        for invalid in (first + stop + usage, first + stop + done, first + usage + done,
                        first + stop + first + usage + done, first + stop + usage + done + first):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                stream_reply(invalid)

    def test_worker_checks_stream_eof_across_network_chunks(self):
        frames = (
            b'data: {"choices":[{"index":0,"delta":{"content":"4"},"finish_reason":"stop"}]}\n\n'
            b'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2,"total_tokens":14}}\n\n'
        )
        done = b'data: [DONE]\n\n'
        tail = b'data: private-sentinel\n\n'
        for chunks, code in (
            ([frames, done], None),
            ([frames + done[:5], done[5:]], None),
            ([frames, done + tail], 'stream_incomplete'),
            ([frames, done, tail], 'stream_incomplete'),
        ):
            with self.subTest(code=code, chunk_lengths=list(map(len, chunks))):
                class Client:
                    def send(self, request, **kwargs):
                        return SimpleNamespace(raise_for_status=lambda: None, iter_bytes=lambda: iter(chunks))

                class Agent:
                    def __init__(self, **kwargs):
                        pass

                    def run_conversation(self, prompt, *, stream_callback, **kwargs):
                        request = SimpleNamespace(method='POST', url=URL, content=json.dumps({
                            'model': 'fixture', 'messages': [{'role': 'user', 'content': prompt}],
                            'stream': True, 'stream_options': {'include_usage': True},
                            'reasoning_effort': 'none', 'max_tokens': OUTPUT_LIMIT,
                        }))
                        response = Client().send(request)
                        consumed = bytearray()
                        for chunk in response.iter_bytes():
                            consumed.extend(chunk)
                            if done in consumed:
                                break
                        stream_callback('4')
                        return {'final_response': '4'}

                    def close(self):
                        pass

                modules = {'httpx': SimpleNamespace(Client=Client, HTTPError=OSError),
                           'run_agent': SimpleNamespace(AIAgent=Agent)}
                with patch.dict(sys.modules, modules), patch.object(sys, 'path', sys.path.copy()):
                    result = run({'source': 'fixture', 'model': 'fixture', 'work': 'fixture', 'stream': True})
                self.assertEqual(result['model_calls'], 1)
                self.assertEqual(result['status'], 'pass' if code is None else 'fail')
                self.assertEqual(result.get('code'), code)
                self.assertNotIn('private-sentinel', json.dumps(result))

    def test_stream_request_requires_usage_and_prevents_fallback(self):
        body = {'model': 'fixture', 'messages': [{'role': 'user', 'content': PROMPT}],
                'reasoning_effort': 'none', 'max_tokens': OUTPUT_LIMIT, 'stream': True,
                'stream_options': {'include_usage': True}}
        request = SimpleNamespace(method='POST', url=URL, content=json.dumps(body))
        self.assertTrue(request_allowed(request, 'fixture', 0, stream=True))
        self.assertFalse(request_allowed(request, 'fixture', 0))
        self.assertFalse(request_allowed(request, 'fixture', 1, stream=True))
        for changes in ({'stream': False}, {'stream_options': {}}, {'stream_options': {'include_usage': False}}):
            request.content = json.dumps(body | changes)
            self.assertFalse(request_allowed(request, 'fixture', 0, stream=True))

    def test_usage_requires_positive_bounded_consistent_counts(self):
        usage = {'prompt_tokens': 653, 'completion_tokens': 2, 'total_tokens': 655}
        self.assertEqual(usage_counts({'usage': usage}), {'input_tokens': 653, 'output_tokens': 2})
        for invalid in ({}, {**usage, 'completion_tokens': True}, {**usage, 'total_tokens': 654},
                        {**usage, 'completion_tokens': 33, 'total_tokens': 686}):
            with self.subTest(usage=invalid), self.assertRaises(ValueError):
                usage_counts({'usage': invalid})
