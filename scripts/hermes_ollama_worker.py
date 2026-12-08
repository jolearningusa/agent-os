"""Fixed synthetic conversation, executed as a separate Seatbelt worker."""

import contextlib
import io
import json
import sys

PROMPT = 'Echo this single character exactly, with no explanation: 4'
URL = 'http://127.0.0.1:11434/v1/chat/completions'
OUTPUT_LIMIT = 32
FAILURE_CODES = frozenset({'worker_failed', 'answer_mismatch', 'hermes_answer_mismatch', 'usage_invalid', 'completion_incomplete'})


def request_allowed(request, model, sent):
    if request.method != 'POST' or str(request.url) != URL or sent:
        return False
    body = json.loads(request.content)
    return (body.get('model') == model and not body.get('stream') and not body.get('tools')
            and body.get('reasoning_effort') == 'none'
            and body.get('max_tokens', body.get('max_completion_tokens')) == OUTPUT_LIMIT
            and sum(message.get('role') == 'user' for message in body['messages']) == 1
            and {'role': 'user', 'content': PROMPT} in body['messages'])


def usage_counts(reply):
    usage = reply.get('usage', {})
    prompt, completion, total = (usage.get(key) for key in
                                  ('prompt_tokens', 'completion_tokens', 'total_tokens'))
    if (any(type(value) is not int or value < 1 for value in (prompt, completion, total))
            or completion > OUTPUT_LIMIT or total != prompt + completion):
        raise ValueError('invalid usage')
    return {'input_tokens': prompt, 'output_tokens': completion}


def run(payload):
    observed = {'status': 'fail', 'code': 'worker_failed', 'model_calls': 0, 'runtime_started': False}
    sys.path.insert(0, payload['source'])
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            import httpx
            from run_agent import AIAgent

            send = httpx.Client.send
            reply = None

            def guarded_send(client, request, *args, **kwargs):
                nonlocal reply
                if not request_allowed(request, payload['model'], observed['model_calls']):
                    raise RuntimeError('request outside single-turn probe')
                # Any failed dispatch still consumes the sole attempt.
                observed['model_calls'] += 1
                kwargs['follow_redirects'] = False
                response = send(client, request, *args, **kwargs)
                response.raise_for_status()
                response.read()
                reply = response.json()
                return response

            httpx.Client.send = guarded_send
            try:
                agent = AIAgent(
                    base_url=URL.removesuffix('/chat/completions'), api_key='fixture-not-a-secret',
                    provider='openai', api_mode='chat_completions', model=payload['model'],
                    enabled_toolsets=[], max_iterations=1, max_tokens=OUTPUT_LIMIT,
                    request_overrides={'temperature': 0, 'extra_body': {'reasoning_effort': 'none'}},
                    quiet_mode=True, skip_memory=True, skip_context_files=True,
                    skip_background_review=True, session_id='synthetic-ollama-probe',
                    run_budget_seconds=90, cwd=payload['work'],
                )
                observed['runtime_started'] = True
                try:
                    agent._disable_streaming = True
                    agent._persist_disabled = True
                    agent.tools = []
                    agent.valid_tool_names = set()
                    result = agent.run_conversation(PROMPT, system_message='For this connectivity check, output only the character requested by the user.',
                                                    task_id='synthetic-ollama-probe')
                finally:
                    agent.close()
            finally:
                httpx.Client.send = send
            if observed['model_calls'] != 1 or reply['choices'][0]['finish_reason'] != 'stop':
                observed['code'] = 'completion_incomplete'
            elif (reply['choices'][0]['message'].get('content') or '').strip() != '4':
                observed['code'] = 'answer_mismatch'
            elif (result.get('final_response') or '').strip() != '4':
                observed['code'] = 'hermes_answer_mismatch'
            else:
                observed['code'] = 'usage_invalid'
                observed.update(usage_counts(reply), status='pass')
                del observed['code']
        except Exception:
            # Neither provider payloads nor Hermes exception details are public output.
            pass
    return observed


if __name__ == '__main__':
    print(json.dumps(run(json.load(sys.stdin)), sort_keys=True))
