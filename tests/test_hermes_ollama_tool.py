"""Worker-level tests for the synthetic tool authorization and result boundary."""

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))

from hermes_ollama_tool import MANIFEST, NAME, PROMPT, PROOF, tool_loop
from hermes_ollama_worker import OUTPUT_LIMIT, URL


class ToolLoopTests(unittest.TestCase):
    def test_tool_dispatch_and_wire_result(self):
        for failure, expected_calls, expected_fulfillments in (
            (None, 2, 1), ('proposal', 1, 0), ('dispatch', 1, 0), ('result', 1, 1),
            ('route', 0, 0), ('route-swallowed', 0, 0), ('late-route', 1, 0),
        ):
            with self.subTest(failure=failure):
                self.exercise(failure, expected_calls, expected_fulfillments)

    def exercise(self, failure, expected_calls, expected_fulfillments):
        tool_call = {'id': 'synthetic-call', 'type': 'function', 'function': {
            'name': NAME, 'arguments': '{"extra":1}' if failure == 'proposal' else '{}',
        }}
        user = {'role': 'user', 'content': PROMPT}
        assistant = {'role': 'assistant', 'tool_calls': [tool_call]}
        usage = {'prompt_tokens': 12, 'completion_tokens': 2, 'total_tokens': 14}
        first = {'choices': [{'finish_reason': 'tool_calls', 'message': assistant}], 'usage': usage}
        second = {'choices': [{'finish_reason': 'stop', 'message': {'content': PROOF}}], 'usage': usage}
        registry = SimpleNamespace(register=Mock(), _generation=1)
        fulfilled = []
        test_send = Mock(side_effect=[
            SimpleNamespace(raise_for_status=Mock(), read=Mock(), close=Mock(),
                            json=Mock(return_value=reply))
            for reply in (first, second)
        ])

        class Client:
            def send(self, request, **kwargs):
                return test_send(request, **kwargs)

        class Agent:
            def _execute_tool_calls(self, message):
                handler = registry.register.call_args.kwargs['handler']
                result = handler({})
                fulfilled.append(result)
                return result

            def run_conversation(self, prompt, **kwargs):
                if failure == 'route-swallowed':
                    try:
                        return self.converse()
                    except (RuntimeError, ValueError):
                        return {'final_response': PROOF}
                return self.converse()

            def converse(self):
                def request(messages, url=URL):
                    return SimpleNamespace(method='POST', url=url, content=json.dumps({
                        'model': 'fixture', 'tools': MANIFEST, 'messages': messages,
                        'reasoning_effort': 'none', 'max_tokens': OUTPUT_LIMIT,
                    }))

                def rejected_route():
                    # The caller catches the route rejection and keeps going with legal requests.
                    with self_test.assertRaises(RuntimeError):
                        client.send(request([user], url='http://127.0.0.1:9/elsewhere'))

                client = Client()
                if failure in ('route', 'route-swallowed'):
                    rejected_route()
                client.send(request([user]))
                if failure == 'late-route':
                    rejected_route()
                dispatch_call = {**tool_call, 'id': 'wrong'} if failure == 'dispatch' else tool_call
                self._execute_tool_calls(SimpleNamespace(tool_calls=[
                    SimpleNamespace(id=dispatch_call['id'], type=dispatch_call['type'],
                                    function=SimpleNamespace(**dispatch_call['function'])),
                ]))
                tool_result = {'role': 'tool', 'tool_call_id': tool_call['id'],
                               'content': 'wrong' if failure == 'result' else PROOF}
                client.send(request([user, assistant, tool_result]))
                return {'final_response': PROOF}

        self_test = self
        observed = {'model_calls': 0}
        original_send = Client.send
        with patch.dict(sys.modules, {'tools.registry': SimpleNamespace(registry=registry)}):
            if failure:
                with self.assertRaises(ValueError):
                    tool_loop(Agent(), Client, original_send, 'fixture', observed)
            else:
                self.assertEqual(tool_loop(Agent(), Client, original_send, 'fixture', observed),
                                 {'input_tokens': 24, 'output_tokens': 4})

        self.assertIs(Client.send, original_send)
        self.assertEqual(observed['model_calls'], expected_calls)
        self.assertEqual(test_send.call_count, expected_calls)
        self.assertEqual(len(fulfilled), expected_fulfillments)
        if failure in ('route', 'route-swallowed'):
            self.assertEqual(observed['code'], 'tool_proposal_rejected')
        elif failure == 'late-route':
            self.assertEqual(observed['code'], 'tool_result_rejected')
