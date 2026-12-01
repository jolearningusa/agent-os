"""Trusted project adapter, executed inside the existing restricted sandbox via -c."""

import contextlib
import copy
import io
import json
import logging
import sys

payload = json.load(sys.stdin)
sys.path.insert(0, payload['project_scripts'])
sys.path.insert(0, payload['source'])
progress = {}
from probe_mock_protocol import ARGS, FINAL, PROMPT, PROOF, SCHEMA, SYSTEM, assert_no_body_files, authorize_tool, body_from_kwargs, content_free_log_record, fingerprint, strict_json


def execute():
    logging.setLogRecordFactory(content_free_log_record)
    import httpx
    from openai.resources.chat.completions import Completions
    from run_agent import AIAgent
    from tools.registry import registry
    import agent.system_prompt as system_prompt
    from agent.context_compressor import ContextCompressor

    prepared, wires, parts_seen, summary_prompts, fulfilled = [], {}, [], [], []
    phase = {'name': 'primary'}
    create = Completions.create
    send = httpx.Client.send
    build_parts = system_prompt.build_system_prompt_parts
    summary_call = ContextCompressor._call_summary_llm

    def parts_hook(*args, **kwargs):
        parts = build_parts(*args, **kwargs)
        parts_seen.append(copy.deepcopy(parts))
        return parts

    def summary_hook(self, prompt, started):
        summary_prompts.append(prompt)
        try:
            return summary_call(self, prompt, started)
        except Exception as exc:
            frames, tb = [], exc.__traceback__
            while tb:
                frames.append({'module': tb.tb_frame.f_globals.get('__name__'),
                               'function': tb.tb_frame.f_code.co_name, 'line': tb.tb_lineno})
                tb = tb.tb_next
            progress['summary_error'] = {'type': type(exc).__name__, 'frames': frames[-8:]}
            raise

    def create_hook(self, *args, **kwargs):
        if args or len(prepared) >= 4:
            raise ValueError('model call budget or unsupported arguments')
        call_id = f'call-{len(prepared) + 1}'
        body = body_from_kwargs(kwargs)
        if phase['name'] == 'primary' and body.get('tools') != [{'type': 'function', 'function': SCHEMA}]:
            raise ValueError('wire tool manifest is not the approved fixture')
        prepared.append({'call_id': call_id, 'kind': phase['name'], 'body': copy.deepcopy(body)})
        kwargs['extra_headers'] = {**(kwargs.get('extra_headers') or {}),
                                   'X-AgentOS-Probe': payload['token'], 'X-AgentOS-Call': call_id}
        return create(self, **kwargs)

    def send_hook(self, request, *args, **kwargs):
        if request.url.host != '127.0.0.1' or request.url.port != payload['port']:
            raise ValueError('route outside mock')
        if request.method == 'POST':
            call_id = request.headers.get('X-AgentOS-Call')
            body = strict_json(request.content)
            item = next(p for p in prepared if p['call_id'] == call_id)
            if body != item['body'] or call_id in wires:
                raise ValueError('prepared versus wire differs or retry occurred')
            wires[call_id] = body
        return send(self, request, *args, **kwargs)

    def handler(arguments):
        authorize_tool(SCHEMA['name'], arguments)
        fulfilled.append(copy.deepcopy(arguments))
        return json.dumps(PROOF, sort_keys=True)

    system_prompt.build_system_prompt_parts = parts_hook
    ContextCompressor._call_summary_llm = summary_hook
    Completions.create = create_hook
    httpx.Client.send = send_hook
    agent = AIAgent(base_url=f"http://127.0.0.1:{payload['port']}/v1", api_key='fixture-not-a-secret',
                    provider='openai', api_mode='chat_completions', model='fixture-hermes',
                    enabled_toolsets=[], max_iterations=4, max_tokens=512,
                    quiet_mode=True, skip_memory=True, skip_context_files=True,
                    skip_background_review=True, session_id='probe-session',
                    run_budget_seconds=120, cwd=payload['work'])
    agent._disable_streaming = True
    agent._persist_disabled = True
    registry.register(name=SCHEMA['name'], toolset='fixture-probe', schema=SCHEMA, handler=handler,
                      check_fn=lambda: True, description='Synthetic probe tool')
    if registry.get_entry(SCHEMA['name']) is None:
        raise ValueError('registered fixture is absent')
    agent.tools = [{'type': 'function', 'function': copy.deepcopy(SCHEMA)}]
    agent.enabled_toolsets = None
    agent.valid_tool_names = {SCHEMA['name']}
    agent._tool_snapshot_generation = registry._generation
    dispatch = agent._execute_tool_calls

    def authorized_dispatch(message, *args, **kwargs):
        if len(message.tool_calls) != 1:
            raise ValueError('fixture permits one tool per response')
        for call in message.tool_calls:
            authorize_tool(call.function.name, strict_json(call.function.arguments))
        return dispatch(message, *args, **kwargs)

    agent._execute_tool_calls = authorized_dispatch
    history = []
    for index in range(8):
        history.extend([{'role': 'user', 'content': f'SYNTHETIC history question {index}.'},
                        {'role': 'assistant', 'content': f'SYNTHETIC history answer {index}.'}])
    result = agent.run_conversation(PROMPT, system_message=SYSTEM, conversation_history=history, task_id='probe-turn')
    if fulfilled != [ARGS] or result.get('final_response') != FINAL or len(prepared) != 2:
        raise ValueError('real tool loop did not match fixture')
    from agent.auxiliary_task_config import _get_auxiliary_task_config
    aux = _get_auxiliary_task_config('compression')
    progress['aux_config'] = {'provider': aux.get('provider'),
        'base_matches': aux.get('base_url') == f"http://127.0.0.1:{payload['port']}/v1",
        'model_matches': aux.get('model') == 'fixture-hermes', 'key_present': bool(aux.get('api_key'))}
    progress['tool_loop_passed'] = True
    phase['name'] = 'summary'
    # The real Hermes prompt builder and auxiliary dispatcher are exercised, not a static summary substitute.
    summary = agent.context_compressor._generate_summary(result['messages'], focus_topic='synthetic proof')
    progress.update(prepared_calls=len(prepared), wire_calls=len(wires), summary_prompts=len(summary_prompts),
                    summary_returned=bool(summary), summary_marker=bool(summary and 'FIXTURE_SUMMARY' in summary))
    if not summary or 'FIXTURE_SUMMARY' not in summary or len(prepared) != 3 or len(summary_prompts) != 1:
        raise ValueError('summary auxiliary path did not execute')
    if not parts_seen:
        raise ValueError('missing assembly sources')
    joined = ['\n\n'.join(p[k] for k in ('stable', 'context', 'volatile') if p[k]) for p in parts_seen]
    primary = [p for p in prepared if p['kind'] == 'primary']
    for item in primary:
        messages = item['body']['messages']
        system = [m['content'] for m in messages if m['role'] == 'system']
        if not system or system[0] not in joined or not any(m.get('content') == PROMPT for m in messages):
            raise ValueError('source assembly or user input missing from request')
    tool_messages = [m for m in primary[1]['body']['messages'] if m['role'] == 'tool']
    if len(tool_messages) != 1 or strict_json(tool_messages[0]['content']) != PROOF:
        raise ValueError('fulfilled proof missing from next request')
    if prepared[2]['body']['messages'] != [{'role': 'user', 'content': summary_prompts[0]}]:
        raise ValueError('summary source differs from actual request')
    calls = [{'session_id': 'probe-session', 'turn_id': 'probe-turn', 'call_id': p['call_id'],
              'parent_call_id': 'call-2' if p['kind'] == 'summary' else None, 'kind': p['kind'],
              'prepared_hash': fingerprint(p['body']), 'wire_hash': fingerprint(wires[p['call_id']]),
              'message_roles': [m['role'] for m in p['body']['messages']]} for p in prepared]
    matched_parts = parts_seen[joined.index(primary[0]['body']['messages'][0]['content'])]
    sources = [{'kind': k, 'hash': fingerprint(matched_parts[k])} for k in ('stable', 'context', 'volatile')]
    sources += [{'kind': 'user_input', 'hash': fingerprint(PROMPT)}, {'kind': 'tool_result', 'hash': fingerprint(PROOF)},
                {'kind': 'summary_prompt', 'hash': fingerprint(summary_prompts[0])}]
    agent.close()
    import hermes_logging
    hermes_logging._stop_queue_listener()
    logging.shutdown()
    try:
        body_audit = assert_no_body_files(payload['work'])
    except ValueError as exc:
        progress['body_audit'] = str(exc)
        raise
    return {'status': 'pass', 'calls': calls, 'sources': sources, 'tool_executions': len(fulfilled),
            'summary_requests': 1, 'raw_body_persisted': False, 'body_audit': body_audit}


try:
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        output = execute()
    print(json.dumps(output))
except Exception as error:
    chain = []
    current = error
    for _ in range(5):
        if current is None:
            break
        frames, tb = [], current.__traceback__
        while tb:
            frames.append({'module': tb.tb_frame.f_globals.get('__name__'),
                           'function': tb.tb_frame.f_code.co_name, 'line': tb.tb_lineno})
            tb = tb.tb_next
        chain.append({'type': type(current).__name__, 'frames': frames[-6:]})
        current = current.__cause__
    print(json.dumps({'status': 'blocked', 'errors': chain, 'progress': progress}))
    raise SystemExit(1)
