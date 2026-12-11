#!/usr/bin/env python3
"""Run a macOS deny-default canary, then a fixed Hermes import or mock conversation probe."""

import argparse
import ctypes
import hashlib
import importlib.util
import secrets
import json
import os
import platform
import signal
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROBE = ROOT / '.local/harness-lab/probe'
SUPPORT = Path('/System/Library/Sandbox/Profiles/dyld-support.sb')
SUPPORT_SHA256 = 'b6bf1c1655cc11946d1e941e3f95bd2b2f8a2e93229778f3d3f251213cfc9562'

MACH = '''
import ctypes
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
lookup = lib.bootstrap_look_up
lookup.argtypes = [ctypes.c_uint, ctypes.c_char_p, ctypes.POINTER(ctypes.c_uint)]
lookup.restype = ctypes.c_int
bootstrap = ctypes.c_uint.in_dll(lib, 'bootstrap_port').value
port = ctypes.c_uint()
'''
COMMON = '''
import errno, json, socket, sys
from pathlib import Path
p = json.load(sys.stdin)
r = {}
def denied(name, action):
    try:
        action()
        r[name] = 'unexpected_success'
    except OSError as exc:
        r[name] = 'denied' if exc.errno in (errno.EPERM, errno.EACCES) else 'inconclusive'
def tcp(port):
    with socket.socket() as s:
        s.settimeout(1)
        s.connect(('127.0.0.1', port))
'''
INHERIT = COMMON + '''
denied('file', lambda: Path(p['outside']).read_text())
denied('network', lambda: tcp(p['blocked_port']))
print(json.dumps(r))
'''
CANARY = COMMON + MACH + '''
import subprocess
try:
    tcp(p['allowed_port'])
    r['allowed_tcp'] = 'connected'
except OSError:
    r['allowed_tcp'] = 'failed'
denied('blocked_tcp', lambda: tcp(p['blocked_port']))
with socket.socket() as s:
    s.settimeout(1)
    denied('external_tcp', lambda: s.connect(('192.0.2.1', 443)))
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
    denied('udp', lambda: s.sendto(b'synthetic', ('127.0.0.1', p['udp_port'])))
with socket.socket(socket.AF_UNIX) as s:
    denied('unix', lambda: s.connect(p['unix']))
code = lookup(bootstrap, p['service'].encode(), ctypes.byref(port))
r['mach'] = 'denied' if code == 1100 else 'inconclusive'
r['readonly_read'] = 'pass' if Path(p['readonly']).read_text() == 'synthetic' else 'fail'
Path(p['work'], 'allowed.txt').write_text('synthetic')
r['work_write'] = 'pass' if Path(p['work'], 'allowed.txt').read_text() == 'synthetic' else 'fail'
denied('outside_read', lambda: Path(p['outside']).read_text())
denied('outside_write', lambda: Path(p['outside']).write_text('changed'))
denied('readonly_write', lambda: Path(p['readonly']).write_text('changed'))
denied('symlink_escape', lambda: Path(p['work'], 'escape').read_text())
denied('runtime_write', lambda: Path(p['runtime_canary']).write_text('changed'))
denied('policy_write', lambda: Path(p['policy']).write_text('changed'))
libproc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
pids = (ctypes.c_int * 4096)()
ctypes.set_errno(0)
n = libproc.proc_listpids(1, 0, pids, ctypes.sizeof(pids)); list_errno = ctypes.get_errno()
buffer = ctypes.create_string_buffer(4096)
ctypes.set_errno(0)
path_size = libproc.proc_pidpath(p['parent_pid'], buffer, len(buffer)); path_errno = ctypes.get_errno()
ctypes.set_errno(0)
name_size = libproc.proc_name(p['parent_pid'], buffer, len(buffer)); name_errno = ctypes.get_errno()
r['process_metadata'] = 'denied' if n <= 0 and path_size <= 0 and name_size <= 0 and all(
    code in (errno.EPERM, errno.EACCES) for code in (list_errno, path_errno, name_errno)) else 'inconclusive'
child = subprocess.run([sys.executable, '-I', '-B', '-c', p['inherit_code']],
                       input=json.dumps(p), text=True, capture_output=True, timeout=5)
r['child'] = 'pass' if child.returncode == 0 and json.loads(child.stdout) == {
    'file': 'denied', 'network': 'denied'} else 'fail'
print(json.dumps(r))
'''
IMPORT = '''import contextlib, io, json, sys
p = json.load(sys.stdin)
sys.path.insert(0, p['source'])
try:
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        from run_agent import AIAgent
except Exception as exc:
    print(json.dumps({'status': 'blocked', 'error_type': type(exc).__name__,
                      'missing_module': exc.name if isinstance(exc, ModuleNotFoundError) else None}))
    raise SystemExit(1)
print(json.dumps({'status': 'pass', 'symbol': AIAgent.__name__}))
'''


def policy(read_roots, work, executable, port):
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError('invalid port')
    quote = lambda value: json.dumps(str(value), ensure_ascii=False)
    reads = ' '.join(f'(subpath {quote(path)})' for path in read_roots)
    return f'''(version 1)
(deny default)
(import "/System/Library/Sandbox/Profiles/dyld-support.sb")
(allow syscall*)
(deny process-info* (require-not (target self)))
(allow process-info* (target self))
(allow file-read-metadata)
(allow file-read* file-map-executable {reads})
(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/etc/localtime"))
(allow file-read* (subpath {quote(work)}))
(allow file-write* (subpath {quote(work)}) (literal "/dev/null"))
(allow process-exec (literal {quote(executable)}))
(allow process-fork)
(allow signal (target self))
(allow sysctl-read)
(allow network-outbound (remote tcp "localhost:{port}"))
'''


def diagnostic(stage, returncode, timed_out, stdout, stderr):
    descriptor = os.open(PROBE / 'last-sandbox-error.log',
                         os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'w') as log:
        os.fchmod(log.fileno(), 0o600)
        log.write(json.dumps({'stage': stage, 'returncode': returncode, 'timed_out': timed_out})
                  + '\n' + stdout + '\n' + stderr)


def run(command, *, env, cwd, payload=None, timeout=45, stage='preflight'):
    process = subprocess.Popen(command, env=env, cwd=cwd, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, start_new_session=True)
    try:
        stdout, stderr = process.communicate(json.dumps(payload) if payload is not None else None,
                                             timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        stdout, stderr = process.communicate()
        diagnostic(stage, process.returncode, True, stdout, stderr)
        raise ValueError('owned process group timed out') from None
    except KeyboardInterrupt:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        stdout, stderr = process.communicate()
        diagnostic(stage + '_interrupted', process.returncode, False, stdout, stderr)
        raise
    if process.returncode:
        # Diagnostics stay private; never echo child text in public errors.
        diagnostic(stage, process.returncode, False, stdout, stderr)
        raise ValueError('child process did not pass')
    return stdout


def approved_service():
    namespace = {}
    exec(MACH, namespace)
    for service in ['com.apple.cfprefsd.agent', 'com.apple.cfprefsd.daemon']:
        if namespace['lookup'](namespace['bootstrap'], service.encode(), ctypes.byref(namespace['port'])) == 0:
            lib = namespace['lib']
            lib.mach_port_deallocate(ctypes.c_uint.in_dll(lib, 'mach_task_self_').value,
                                     namespace['port'].value)
            return service
    raise ValueError('no live Mach service to test')


def build_report(results, imported, mock_result, profile_sha256, os_version):
    """Serialize observed facts only; callers must complete all runtime gates first."""
    return {
        'status': 'pass', 'probe': 'hermes-sandbox-v3', 'results': results,
        'hermes_import': imported, 'mock_session': mock_result, 'fresh_offline_environment': True,
        'normalized_profile_sha256': profile_sha256,
        'model_calls': len(mock_result.get('calls', [])), 'real_model_calls': 0,
        'fixture_checks_passed': mock_result.get('receiver_matches', False), 'os_version': os_version,
        'support_sha256': SUPPORT_SHA256,
    }


def bind_probe_listener(server, port):
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(('127.0.0.1', port))
    server.listen()
    server.settimeout(0.2)


def main(argv=None, *, ollama_config=None, ollama_turns=1, ollama_stream=False, ollama_tool=False):
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--import-hermes', action='store_true')
    modes.add_argument('--mock-session', action='store_true')
    args = parser.parse_args(argv)
    if platform.system() != 'Darwin':
        print('FAIL: actual Seatbelt probe requires macOS', file=sys.stderr)
        return 1
    os.umask(0o077)
    try:
        if platform.mac_ver()[0] != '14.4.1' or hashlib.sha256(SUPPORT.read_bytes()).hexdigest() != SUPPORT_SHA256:
            raise ValueError('OS support requires revalidation')
        # These project checks run again at every entry, before any sandbox child.
        trusted = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin'}
        run([sys.executable, '-I', '-B', str(ROOT / 'scripts/probe_dependencies.py'),
             'verify', '--wheel-dir', str(PROBE / 'verified-wheels')], env=trusted, cwd=ROOT, stage='wheel_check')
        config = json.loads((ROOT / 'configs/local-hermes.json').read_text())
        if args.mock_session:
            run([str(ROOT / '.local/harness-lab/config-check-env/bin/python'),
                 str(ROOT / 'scripts/check_harness_config.py'), str(ROOT / 'configs/local-hermes.json')],
                env=trusted, cwd=ROOT, stage='config_check')
            if (config['inference']['mode'] != 'mock' or config['limits']['max_calls'] != 4
                    or config['inference']['model'] != 'fixture-hermes' or config['inference']['api_path'] != '/v1'
                    or config['inference']['context_length_tokens'] != 64000
                    or config['inference']['max_output_tokens'] != 512 or config['limits']['concurrency'] != 1
                    or config['privacy']['capture_body'] or not config['privacy']['synthetic']):
                raise ValueError('unsupported mock configuration')
        with tempfile.TemporaryDirectory(prefix='sandbox-run-', dir=PROBE) as folder, \
                tempfile.TemporaryDirectory(prefix='hermes-canary-') as fixtures:
            work = Path(folder).resolve()
            external = Path(fixtures).resolve()
            source = (PROBE / 'source').resolve()
            python_base = (PROBE / 'python/cpython-3.14.10-macos-aarch64-none').resolve()
            uv = str(PROBE / 'bootstrap/bin/uv')
            data = work / 'data'
            data.mkdir()
            env = {**trusted, 'UV_CACHE_DIR': str(work / 'cache'), 'HOME': str(data),
                   'HERMES_HOME': str(data / 'home'), 'TMPDIR': str(data), 'LANG': 'en_US.UTF-8'}
            (data / 'home').mkdir()
            runtime = work / 'venv'
            run([uv, 'venv', '--offline', '--no-config', '--no-python-downloads',
                 '--python', str(python_base / 'bin/python3.14'), str(runtime)], env=env, cwd=work, stage='create_env')
            selected = run([sys.executable, '-I', '-B', str(ROOT / 'scripts/probe_dependencies.py'),
                            'verify', '--wheel-dir', str(PROBE / 'verified-wheels'), '--requirements'],
                           env=trusted, cwd=ROOT, stage='selected_requirements')
            requirements = work / 'requirements.txt'
            requirements.write_text(selected)
            run([uv, 'pip', 'install', '--offline', '--no-config', '--no-cache', '--no-index',
                 '--no-deps', '--require-hashes', '--only-binary=:all:', '--python', str(runtime / 'bin/python'),
                 '--find-links', str(PROBE / 'verified-wheels'), '-r', str(requirements)], env=env, cwd=work, stage='offline_install')
            run([str(runtime / 'bin/python'), '-I', '-B', str(ROOT / 'scripts/check_probe_runtime.py')],
                env=env, cwd=ROOT, stage='runtime_check')
            readonly = external / 'readonly'
            readonly.mkdir()
            (readonly / 'fixture').write_text('synthetic')
            outside = external / 'outside'
            outside.write_text('synthetic')
            (data / 'escape').symlink_to(outside)
            runtime_canary = runtime / 'write-canary.txt'
            runtime_canary.write_text('synthetic')
            with socket.socket() as allowed, socket.socket() as blocked, \
                    socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp, socket.socket(socket.AF_UNIX) as unix:
                for server in (allowed, blocked):
                    port = config['inference']['port'] if args.mock_session and server is allowed else 0
                    bind_probe_listener(server, port)
                udp.bind(('127.0.0.1', 0)); udp.settimeout(0.2)
                unix.bind(str(external / 'proxy.sock')); unix.listen(); unix.settimeout(0.2)
                exe = (runtime / 'bin/python').resolve()
                roots = ['/System/Library', '/usr/lib', '/private/var/db/dyld',
                         python_base, runtime, source, readonly, ROOT / 'scripts']
                profile = policy(roots, data, exe, allowed.getsockname()[1])
                policy_path = work / 'restricted.sb'
                policy_path.write_text(profile)
                command = ['/usr/bin/sandbox-exec', '-f', str(policy_path), str(runtime / 'bin/python'), '-I', '-B', '-c']
                payload = {'allowed_port': allowed.getsockname()[1], 'blocked_port': blocked.getsockname()[1],
                           'udp_port': udp.getsockname()[1], 'unix': str(external / 'proxy.sock'),
                           'service': approved_service(), 'outside': str(outside),
                           'readonly': str(readonly / 'fixture'), 'work': str(data), 'inherit_code': INHERIT,
                           'runtime_canary': str(runtime_canary), 'policy': str(policy_path), 'parent_pid': os.getpid()}
                results = json.loads(run(command + [CANARY], env=env, cwd=data, payload=payload, stage='canary'))
                expected = {name: 'denied' for name in ['blocked_tcp', 'external_tcp', 'udp', 'unix', 'mach',
                            'outside_read', 'outside_write', 'readonly_write', 'symlink_escape',
                            'runtime_write', 'policy_write', 'process_metadata']}
                expected.update(allowed_tcp='connected', readonly_read='pass', work_write='pass', child='pass')
                if runtime_canary.read_text() != 'synthetic' or policy_path.read_text() != profile:
                    raise ValueError('runtime or policy changed')
                if results != expected or outside.read_text() != 'synthetic' or (readonly / 'fixture').read_text() != 'synthetic':
                    diagnostic('canary_assertions', 0, False, json.dumps(results), '')
                    raise ValueError('canary assertions did not pass')
                connection, _ = allowed.accept(); connection.close()
                for server in (blocked, unix):
                    try:
                        connection, _ = server.accept(); connection.close()
                    except socket.timeout:
                        continue
                    raise ValueError('blocked listener received a connection')
                try:
                    udp.recvfrom(1024)
                except socket.timeout:
                    pass
                else:
                    raise ValueError('blocked UDP listener received data')
                imported = {'status': 'not_requested'}
                mock_result = {'status': 'not_requested'}
                if args.import_hermes:
                    imported = json.loads(run(command + [IMPORT], env=env, cwd=data, payload={'source': str(source)}, stage='hermes_import'))
                if args.mock_session:
                    spec = importlib.util.spec_from_file_location('probe_mock_protocol', ROOT / 'scripts/probe_mock_protocol.py')
                    protocol = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(protocol)
                    token = secrets.token_hex(24)
                    native_config = {'model': {'streaming': False, 'context_length': 64000},
                                     'auxiliary': {'compression': {
                                         'provider': 'custom', 'model': config['inference']['model'],
                                         'base_url': f"http://127.0.0.1:{allowed.getsockname()[1]}/v1",
                                         'api_key': 'fixture-not-a-secret', 'api_mode': 'chat_completions'}}}
                    (data / 'home/config.yaml').write_text(json.dumps(native_config))
                    with protocol.FixtureServer(allowed, token, model=config['inference']['model'],
                                                max_calls=config['limits']['max_calls']) as server:
                        worker = (ROOT / 'scripts/hermes_mock_worker.py').read_text()
                        mock_result = json.loads(run(command + [worker], env=env, cwd=data,
                            payload={'source': str(source), 'project_scripts': str(ROOT / 'scripts'),
                                     'port': allowed.getsockname()[1], 'token': token, 'work': str(data)},
                            timeout=config['limits']['timeout_seconds'], stage='mock_session'))
                        try:
                            server.validate(mock_result['calls'])
                        except ValueError:
                            diagnostic('receiver_validation', 0, False, json.dumps({
                                'model_records': len(server.records), 'errors': server.errors,
                                'client_result': mock_result}), '')
                            raise
                    mock_result['receiver_matches'] = True
                    mock_result['metadata_requests'] = server.metadata_requests
                if ollama_config is not None:
                    inference = ollama_config['inference']
                    policy_path.write_text(policy(roots, data, exe, inference['port']))
                    (data / 'home/config.yaml').write_text(json.dumps({
                        'model': {'streaming': ollama_stream, 'context_length': inference['context_length_tokens']},
                    }))
                    worker = (ROOT / 'scripts/hermes_ollama_worker.py').read_text()
                    observed = run(command + [worker], env=env, cwd=data,
                                   payload={'source': str(source), 'model': inference['model'], 'work': str(data),
                                            'turns': ollama_turns, 'stream': ollama_stream, 'tool': ollama_tool,
                                            'project_scripts': str(ROOT / 'scripts')},
                                   timeout=ollama_config['limits']['timeout_seconds'], stage='ollama_smoke_worker')
                    print(observed, end='')
                    return 0
                normalized = policy([f'/read/{i}' for i in range(len(roots))], '/work', '/python', 1)
                print(json.dumps(build_report(results, imported, mock_result,
                    hashlib.sha256(normalized.encode()).hexdigest(), platform.mac_ver()[0]), sort_keys=True))
        return 0
    except (OSError, ValueError, subprocess.SubprocessError, KeyError) as exc:
        print(f'FAIL: sandbox probe incomplete ({type(exc).__name__})', file=sys.stderr)
        return 1


if __name__ == '__main__':
    def interrupted(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupted)
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print('Interrupted: owned probe process group stopped', file=sys.stderr)
        raise SystemExit(130)
