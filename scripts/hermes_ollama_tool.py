"""Authorize and verify the one synthetic Hermes tool dispatch."""

import contextlib
import copy

from hermes_ollama_worker import OUTPUT_LIMIT, URL, usage_counts
from probe_mock_protocol import strict_json

NAME = 'fixture_lookup'
PROOF = '42'
PROMPT = 'Call fixture_lookup with no arguments now. Then echo only the number in its result.'
SCHEMA = {
    'name': NAME,
    'description': 'Return the synthetic test number.',
    'parameters': {'type': 'object', 'properties': {}, 'additionalProperties': False},
}
MANIFEST = [{'type': 'function', 'function': SCHEMA}]


def proposal(call):
    function = call['function']
    call_id = call['id']
    if (call.get('type') != 'function' or function['name'] != NAME or strict_json(function['arguments']) != {}
            or not isinstance(call_id, str) or not call_id or len(call_id) > 128):
        raise ValueError('unauthorized tool proposal')
    return call_id


def verify_request(body, model, prior_call_id):
    if (body['model'] != model or body.get('stream', False) is not False or body.get('tools') != MANIFEST
            or body.get('reasoning_effort') != 'none'
            or body.get('max_tokens', body.get('max_completion_tokens')) != OUTPUT_LIMIT):
        raise ValueError('unexpected tool request profile')
    messages = [message for message in body['messages'] if message['role'] not in ('system', 'developer')]
    roles = ['user'] if prior_call_id is None else ['user', 'assistant', 'tool']
    if [message['role'] for message in messages] != roles or messages[0]['content'] != PROMPT:
        raise ValueError('unexpected tool history')
    if prior_call_id is not None:
        calls = messages[1]['tool_calls']
        result = messages[2]
        if (len(calls) != 1 or proposal(calls[0]) != prior_call_id
                or result['tool_call_id'] != prior_call_id or result['content'] != PROOF):
            raise ValueError('unexpected tool result')


def tool_loop(agent, client_class, send, model, observed):
    from tools.registry import registry

    call_id = None
    fulfilled = False
    replies = []
    denied = False
    route_rejected = False
    dispatch_active = False
    dispatch = agent._execute_tool_calls
    previous_send = client_class.send

    def handler(arguments):
        nonlocal fulfilled
        if not dispatch_active or fulfilled or arguments != {}:
            raise ValueError('unexpected fulfillment')
        fulfilled = True
        return PROOF

    def authorized_dispatch(message, *args, **kwargs):
        nonlocal denied, dispatch_active
        if denied or route_rejected or dispatch_active:
            raise ValueError('tool dispatch denied')
        denied = True
        observed['code'] = 'tool_dispatch_rejected'
        calls = message.tool_calls
        if fulfilled or call_id is None or len(calls) != 1:
            raise ValueError('tool dispatch denied')
        call = calls[0]
        dispatch_call = {'id': call.id, 'type': call.type,
                         'function': {'name': call.function.name, 'arguments': call.function.arguments}}
        if proposal(dispatch_call) != call_id:
            raise ValueError('tool dispatch denied')
        dispatch_active = True
        try:
            outcome = dispatch(message, *args, **kwargs)
        finally:
            dispatch_active = False
        denied = not fulfilled
        if fulfilled:
            observed['code'] = 'tool_result_rejected'
        return outcome

    def guarded_send(client, request, *args, **kwargs):
        nonlocal call_id, denied, route_rejected
        if request.method != 'POST' or str(request.url) != URL:
            # A route rejection fails the whole probe, even if the caller catches it and continues.
            route_rejected = True
            observed['code'] = 'tool_proposal_rejected' if observed['model_calls'] == 0 else 'tool_result_rejected'
            raise RuntimeError('outside synthetic tool route')
        if denied or route_rejected or dispatch_active:
            raise ValueError('tool request denied')
        denied = True
        attempt = observed['model_calls']
        observed['code'] = 'tool_proposal_rejected' if attempt == 0 else 'tool_result_rejected'
        if attempt >= 2 or (attempt == 1 and not fulfilled):
            raise ValueError('tool request budget exceeded')
        verify_request(strict_json(request.content), model, call_id)
        observed['model_calls'] += 1
        kwargs['follow_redirects'] = False
        with contextlib.closing(send(client, request, *args, **kwargs)) as response:
            response.raise_for_status()
            response.read()
            reply = response.json()
            choices = reply['choices']
            if len(choices) != 1:
                raise ValueError('unexpected tool response')
            choice = choices[0]
            calls = choice['message'].get('tool_calls') or []
            if attempt == 0:
                if choice['finish_reason'] != 'tool_calls' or len(calls) != 1:
                    raise ValueError('missing tool proposal')
                call_id = proposal(calls[0])
            elif calls or choice['finish_reason'] != 'stop' or (choice['message'].get('content') or '').strip() != PROOF:
                raise ValueError('unexpected tool completion')
            replies.append(usage_counts(reply))
        observed['code'] = 'tool_dispatch_rejected' if attempt == 0 else 'tool_loop_failed'
        denied = False
        return response

    registry.register(name=NAME, toolset='fixture-probe', schema=copy.deepcopy(SCHEMA), handler=handler,
                      check_fn=lambda: True, description=SCHEMA['description'])
    agent.tools = copy.deepcopy(MANIFEST)
    agent.enabled_toolsets = None
    agent.valid_tool_names = {NAME}
    agent._tool_snapshot_generation = registry._generation
    agent._execute_tool_calls = authorized_dispatch
    client_class.send = guarded_send
    try:
        result = agent.run_conversation(
            PROMPT, system_message='Follow the synthetic tool instruction exactly.',
            task_id='synthetic-ollama-tool',
        )
    finally:
        client_class.send = previous_send
        agent._execute_tool_calls = dispatch
    if denied or route_rejected or not fulfilled or len(replies) != 2 or (result.get('final_response') or '').strip() != PROOF:
        raise ValueError('tool loop incomplete')
    return {key: sum(reply[key] for reply in replies) for key in replies[0]}
