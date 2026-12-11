"""Fixed synthetic conversation, executed as a separate Seatbelt worker."""

import contextlib
import io
import json
import re
import sys
import uuid

PROMPT = 'Echo this single character exactly, with no explanation: 4'
FOLLOW_UP = 'Repeat your previous answer, with no explanation.'
URL = 'http://127.0.0.1:11434/v1/chat/completions'
OUTPUT_LIMIT = 32
STREAM_LIMIT = 64 * 1024
SSE_DONE = re.compile(rb'data: \[DONE\]\r?\n\r?\n')
SSE_DONE_MAX_BYTES = len(b'data: [DONE]\r\n\r\n')
FAILURE_CODES = frozenset({'worker_failed', 'answer_mismatch', 'hermes_answer_mismatch', 'usage_invalid', 'completion_incomplete', 'history_mismatch', 'stream_incomplete', 'stream_callback_mismatch', 'tool_loop_failed', 'tool_proposal_rejected', 'tool_dispatch_rejected', 'tool_result_rejected'})


def dialogue(messages):
    return [{'role': message['role'], 'content': message.get('content')}
            for message in messages if message.get('role') in ('user', 'assistant')]


def request_allowed(request, model, sent, expected=None, *, stream=False):
    if request.method != 'POST' or str(request.url) != URL or sent:
        return False
    body = json.loads(request.content)
    expected = [{'role': 'user', 'content': PROMPT}] if expected is None else expected
    messages = body['messages']
    return (body.get('model') == model and body.get('stream', False) is stream
            and (not stream or body.get('stream_options') == {'include_usage': True})
            and not body.get('tools')
            and body.get('reasoning_effort') == 'none'
            and body.get('max_tokens', body.get('max_completion_tokens')) == OUTPUT_LIMIT
            and all(message.get('role') in ('system', 'developer', 'user', 'assistant') for message in messages)
            and dialogue(messages) == expected)


def usage_counts(reply):
    usage = reply.get('usage', {})
    prompt, completion, total = (usage.get(key) for key in
                                  ('prompt_tokens', 'completion_tokens', 'total_tokens'))
    if (any(type(value) is not int or value < 1 for value in (prompt, completion, total))
            or completion > OUTPUT_LIMIT or total != prompt + completion):
        raise ValueError('invalid usage')
    return {'input_tokens': prompt, 'output_tokens': completion}


def observe_stream(chunks, captured):
    iterator = iter(chunks)
    for chunk in iterator:
        previous_size = len(captured)
        if previous_size + len(chunk) > STREAM_LIMIT:
            raise ValueError('stream size exceeded')
        captured.extend(chunk)
        terminal = SSE_DONE.search(captured, max(0, previous_size - SSE_DONE_MAX_BYTES))
        if terminal is not None:
            # The SDK stops iterating on [DONE]. Verify HTTP EOF before handing it over.
            if terminal.end() != len(captured) or any(iterator):
                raise ValueError('trailing stream bytes')
        yield chunk


def stream_reply(data):
    """Fold Ollama's SSE data events into the non-stream reply shape."""
    events = bytes(data).replace(b'\r\n', b'\n').split(b'\n\n')
    if events[-2:] != [b'data: [DONE]', b'']:
        raise ValueError('missing stream terminator')
    content = []
    finish = None
    usage = None
    for event in events[:-2]:
        if not event.startswith(b'data: ') or b'\n' in event:
            raise ValueError('unexpected stream frame')
        chunk = json.loads(event[6:])
        choices = chunk['choices']
        if choices:
            if finish is not None or len(choices) != 1 or choices[0].get('index') != 0:
                raise ValueError('unexpected stream choice')
            choice = choices[0]
            content.append(choice['delta'].get('content') or '')
            finish = choice.get('finish_reason')
        if chunk.get('usage') is not None:
            if usage is not None or finish is None:
                raise ValueError('unexpected usage frame')
            usage = chunk['usage']
    if finish != 'stop' or usage is None:
        raise ValueError('incomplete stream')
    return {'choices': [{'message': {'content': ''.join(content)}, 'finish_reason': finish}], 'usage': usage}


def run(payload):
    observed = {'status': 'fail', 'code': 'worker_failed', 'model_calls': 0, 'runtime_started': False}
    if payload.get('tool'):
        sys.path.insert(0, payload['project_scripts'])
    sys.path.insert(0, payload['source'])
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            import httpx
            from run_agent import AIAgent

            send = httpx.Client.send
            reply = None
            expected = None
            turn_start = 0
            streaming = payload.get('stream', False)
            captured = bytearray()
            deltas = []

            def guarded_send(client, request, *args, **kwargs):
                nonlocal reply
                if expected is None or not request_allowed(
                    request, payload['model'], observed['model_calls'] - turn_start, expected, stream=streaming,
                ):
                    if expected is not None and len(expected) == 3 and str(request.url) == URL:
                        observed['code'] = 'history_mismatch'
                    raise RuntimeError('request outside single-turn probe')
                # Any failed dispatch still consumes the sole attempt.
                observed['model_calls'] += 1
                kwargs['follow_redirects'] = False
                response = send(client, request, *args, **kwargs)
                response.raise_for_status()
                if streaming:
                    iterator = response.iter_bytes

                    def observe_bytes(*args, **kwargs):
                        try:
                            yield from observe_stream(iterator(*args, **kwargs), captured)
                        except (ValueError, httpx.HTTPError):
                            observed['code'] = 'stream_incomplete'
                            raise

                    response.iter_bytes = observe_bytes
                else:
                    response.read()
                    reply = response.json()
                return response

            httpx.Client.send = guarded_send
            try:
                agent = AIAgent(
                    base_url=URL.removesuffix('/chat/completions'), api_key='fixture-not-a-secret',
                    provider='openai', api_mode='chat_completions', model=payload['model'],
                    enabled_toolsets=[], max_iterations=2 if payload.get('tool') else 1, max_tokens=OUTPUT_LIMIT,
                    request_overrides={'temperature': 0, 'extra_body': {'reasoning_effort': 'none'}},
                    quiet_mode=True, skip_memory=True, skip_context_files=True,
                    skip_background_review=True, session_id='synthetic-ollama-probe',
                    run_budget_seconds=90, cwd=payload['work'],
                )
                observed['runtime_started'] = True
                try:
                    agent._disable_streaming = not streaming
                    agent._persist_disabled = True
                    agent.tools = []
                    agent.valid_tool_names = set()
                    if payload.get('tool'):
                        from hermes_ollama_tool import tool_loop
                        observed['code'] = 'tool_loop_failed'
                        totals = tool_loop(agent, httpx.Client, send, payload['model'], observed)
                        observed['code'] = 'worker_failed'
                    else:
                        turns = payload.get('turns', 1)
                        prompts = [PROMPT] if turns == 1 else [
                            f'Synthetic marker {uuid.uuid4().hex}. {PROMPT}', FOLLOW_UP,
                        ]
                        history = []
                        expected_history = []
                        totals = {'input_tokens': 0, 'output_tokens': 0}
                        for index, prompt in enumerate(prompts):
                            expected = [*expected_history, {'role': 'user', 'content': prompt}]
                            turn_start = observed['model_calls']
                            reply = None
                            result = agent.run_conversation(
                                prompt, system_message='For this connectivity check, output only the requested character.',
                                conversation_history=history, stream_callback=deltas.append if streaming else None,
                                task_id=f'synthetic-ollama-probe-{index}',
                            )
                            expected = None
                            if observed['code'] in ('history_mismatch', 'stream_incomplete'):
                                return observed
                            if streaming:
                                observed['code'] = 'stream_incomplete'
                                reply = stream_reply(captured)
                                observed['code'] = 'stream_callback_mismatch'
                                if ''.join(deltas).strip() != '4':
                                    return observed
                            if observed['model_calls'] != turn_start + 1 or reply['choices'][0]['finish_reason'] != 'stop':
                                observed['code'] = 'completion_incomplete'
                                return observed
                            if (reply['choices'][0]['message'].get('content') or '').strip() != '4':
                                observed['code'] = 'answer_mismatch'
                                return observed
                            if (result.get('final_response') or '').strip() != '4':
                                observed['code'] = 'hermes_answer_mismatch'
                                return observed
                            observed['code'] = 'usage_invalid'
                            for key, count in usage_counts(reply).items():
                                totals[key] += count
                            observed['code'] = 'worker_failed'
                            if index + 1 < len(prompts):
                                history = dialogue(result['messages'])
                                assistant = {'role': 'assistant', 'content': reply['choices'][0]['message']['content']}
                                expected_history = [{'role': 'user', 'content': prompt}, assistant]
                                if history != expected_history:
                                    observed['code'] = 'history_mismatch'
                                    return observed
                finally:
                    agent.close()
            finally:
                httpx.Client.send = send
            observed.update(totals, status='pass')
            del observed['code']
        except Exception:
            # Neither provider payloads nor Hermes exception details are public output.
            pass
    return observed


if __name__ == '__main__':
    print(json.dumps(run(json.load(sys.stdin)), sort_keys=True))
