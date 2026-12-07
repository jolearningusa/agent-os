"""Local DSH end-to-end environment: prepare, up, status, smoke, down.

Spec: docs/dsh_specs/dsh-local-e2e.md. Each command prints one JSON object on
stdout. Prompts, replies and file contents are never printed or recorded.
"""

import argparse
import hashlib
import http.client
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCK_FILE = ROOT / 'dsh.lock.json'
LAB = ROOT / '.local' / 'harness-lab' / 'dsh-e2e'
MIN_NODE = (24, 9, 0)
MOCK_KEY = 'mock-key'  # fixed synthetic value accepted by the local mock server, not a secret
MOCK_REPLY = 'DSH local e2e mock reply.'
RUN_ID = re.compile(r'^[a-z0-9][a-z0-9-]{0,39}$')
HOST = '127.0.0.1'
START_TIMEOUT = 90.0
STOP_TIMEOUT = 15.0


class Failure(Exception):
    def __init__(self, code, stage):
        super().__init__(code)
        self.code, self.stage = code, stage


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Failure('invalid_arguments', 'arguments')


def lock():
    return json.loads(LOCK_FILE.read_text(encoding='utf-8'))


def dsh_dir(data=None):
    return ROOT / (data or lock())['submodule_path']


def verify_source(data):
    """Submodule commit and pinned file hashes must match dsh.lock.json."""
    source = dsh_dir(data)
    try:
        head = subprocess.run(['git', '-C', str(source), 'rev-parse', 'HEAD'], capture_output=True,
                              text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        raise Failure('submodule_missing', 'source')
    if head != data['commit']:
        raise Failure('submodule_commit_mismatch', 'source')
    for name, expected in data['source_files_sha256'].items():
        path = source / name
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise Failure('source_hash_mismatch', 'source')
    return head


def parse_version(text):
    match = re.match(r'^v?(\d+)\.(\d+)\.(\d+)', text.strip())
    return tuple(int(part) for part in match.groups()) if match else None


def check_node():
    node = shutil.which('node')
    if not node:
        raise Failure('node_missing', 'toolchain')
    version = parse_version(subprocess.run([node, '--version'], capture_output=True, text=True).stdout)
    if version is None or version < MIN_NODE:
        raise Failure('node_too_old', 'toolchain')
    if not shutil.which('pnpm'):
        raise Failure('pnpm_missing', 'toolchain')
    return node, '.'.join(map(str, version))


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path, 0o700)
    return path


def prepared_marker():
    return LAB / 'prepared.json'


def read_json(path):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def write_json(path, data):
    tmp = path.with_name(path.name + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        json.dump(data, handle, indent=2, sort_keys=True)
        handle.write('\n')
    os.replace(tmp, path)


def toolchain_env(extra=None):
    env = dict(os.environ)
    # DSH's postinstall git-hook installer refuses to run inside a submodule
    # checkout; CI=true is its supported skip and changes nothing else we use.
    env.update(CI='true', COREPACK_ENABLE_DOWNLOAD_PROMPT='0')
    env.update(extra or {})
    return env


def built_cli(source):
    return source / 'apps' / 'cli' / 'lib' / 'bin.js'


def prepare(args):
    os.umask(0o077)
    data = lock()
    result = {'commit': verify_source(data)}
    _, result['node'] = check_node()
    private_dir(LAB)
    source = dsh_dir(data)
    log_path = LAB / 'prepare.log'
    steps = [] if args.skip_install else [['pnpm', 'install', '--frozen-lockfile']]
    steps.append(['pnpm', 'run', 'build:artifacts'])
    with open(log_path, 'w', encoding='utf-8') as log:
        for step in steps:
            stage = 'install' if 'install' in step else 'build'
            if subprocess.run(step, cwd=source, env=toolchain_env(), stdout=log, stderr=subprocess.STDOUT).returncode:
                raise Failure(stage + '_failed', stage)
    if not built_cli(source).is_file():
        raise Failure('build_artifacts_missing', 'build')
    write_json(prepared_marker(), {'commit': data['commit'], 'prepared_at': int(time.time())})
    result['log'] = str(log_path.relative_to(ROOT))
    return result


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


def port_open(port, timeout=0.5):
    try:
        with socket.create_connection((HOST, port), timeout=timeout):
            return True
    except OSError:
        return False


def request(port, path='/', headers=None, timeout=5.0):
    """GET without following redirects; returns (status, headers)."""
    headers = dict(headers or {})
    conn = http.client.HTTPConnection(HOST, port, timeout=timeout)
    try:
        conn.putrequest('GET', path, skip_host='Host' in headers)
        for name, value in headers.items():
            conn.putheader(name, value)
        conn.endheaders()
        response = conn.getresponse()
        response.read()
        return response.status, response.getheaders()
    finally:
        conn.close()


def http_get(port, path='/', host_header=None, timeout=5.0):
    return request(port, path, {'Host': host_header} if host_header else None, timeout)[0]


WEB_URL = re.compile(r'dsh web: (http://127\.0\.0\.1:(\d+)/\S*)')


def announced_url(log_path, port):
    """The access URL DSH prints at startup; it carries a per-run token."""
    try:
        text = log_path.read_text(encoding='utf-8', errors='replace')
    except OSError:
        return None
    for match in WEB_URL.finditer(text):
        if int(match.group(2)) == port:
            return match.group(1)
    return None


def process_start(pid):
    """Process start time string from ps; identifies a PID across reuse."""
    out = subprocess.run(['ps', '-o', 'lstart=', '-p', str(pid)], capture_output=True, text=True)
    return out.stdout.strip() or None


def alive(entry):
    return bool(entry) and process_start(entry['pid']) == entry['start']


def spawn(cmd, cwd, env, log_path):
    log = open(log_path, 'ab')
    try:
        proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=log,
                                stderr=subprocess.STDOUT, start_new_session=True)
    finally:
        log.close()
    for _ in range(50):
        start = process_start(proc.pid)
        if start:
            return {'pid': proc.pid, 'start': start}, proc
        time.sleep(0.02)
    return {'pid': proc.pid, 'start': None}, proc


def stop(entry):
    """Signal a recorded process group only if the PID still has its recorded start time."""
    if not alive(entry):
        return True
    for sig, wait in ((signal.SIGTERM, STOP_TIMEOUT), (signal.SIGKILL, 5.0)):
        try:
            os.killpg(entry['pid'], sig)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            if not alive(entry):
                return True
            time.sleep(0.1)
    return not alive(entry)


def run_dir(run):
    if not RUN_ID.match(run):
        raise Failure('invalid_run_id', 'arguments')
    return LAB / run


def home_snapshot():
    """Names, sizes and mtimes under the user's own ~/.dsh; detects changes without reading content."""
    base = Path.home() / '.dsh'
    if not base.exists():
        return 'absent'
    digest = hashlib.sha256()
    for path in sorted(base.rglob('*')):
        try:
            stat = path.lstat()
        except OSError:
            continue
        digest.update(f'{path.relative_to(base)}\0{stat.st_size}\0{stat.st_mtime_ns}\n'.encode())
    return digest.hexdigest()


def wait_until(check, timeout, procs):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if any(proc.poll() is not None for proc in procs):
            return False
        if check():
            return True
        time.sleep(0.25)
    return False


def web_ready(port, log_path):
    return announced_url(log_path, port) is not None and port_open(port)


def status_of(state):
    procs = state.get('processes', {})
    running = {name: alive(entry) for name, entry in procs.items()}
    reachable = {'web': port_open(state['ports']['web'])}
    if 'mock' in state['ports']:
        reachable['mock'] = port_open(state['ports']['mock'])
    if all(running.values()) and all(reachable.values()):
        value = 'running'
    elif not any(running.values()) and not any(reachable.values()):
        value = 'stopped'
    else:
        value = 'stale'
    return value, running, reachable


def public_state(state):
    keys = ('run', 'model_mode', 'ports', 'url', 'commit', 'started_at')
    return {key: state[key] for key in keys if key in state}


def up(args):
    os.umask(0o077)
    run_dir(args.run)
    data = lock()
    commit = verify_source(data)
    node, _ = check_node()
    marker = read_json(prepared_marker())
    source = dsh_dir(data)
    if not marker or marker.get('commit') != commit or not built_cli(source).is_file():
        raise Failure('not_prepared', 'prepare')
    if args.model_mode == 'real' and not os.environ.get('DEEPSEEK_API_KEY'):
        raise Failure('api_key_missing', 'model')
    base = private_dir(run_dir(args.run))
    state_path = base / 'state.json'
    previous = read_json(state_path)
    if previous:
        value, _, _ = status_of(previous)
        if value == 'running':
            return dict(public_state(previous), state='running', reused=True)
        if value == 'stale':
            raise Failure('stale_run_needs_down', 'state')
    lock_path = base / 'up.lock'
    try:
        fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise Failure('start_in_progress', 'state')
    os.close(fd)
    started = {}
    try:
        for name in ('home', 'workspace', 'logs'):
            private_dir(base / name)
        web_port = args.port or free_port()
        if port_open(web_port):
            raise Failure('port_in_use', 'ports')
        ports = {'web': web_port}
        env = toolchain_env({'DSH_HOME': str(base / 'home')})
        env.pop('CI', None)
        procs = []
        if args.model_mode == 'mock':
            ports['mock'] = free_port()
            mock_cmd = [node, '--import', 'tsx', 'packages/test-support/llm-mock-server/src/bin.ts',
                        '--host', HOST, '--port', str(ports['mock']), '--api-key', MOCK_KEY,
                        '--sequence', 'success', '--repeat-last', '--success-text', MOCK_REPLY]
            started['mock'], proc = spawn(mock_cmd, source, env, base / 'logs' / 'mock.jsonl')
            procs.append(proc)
            if not wait_until(lambda: port_open(ports['mock']), START_TIMEOUT, procs):
                raise Failure('mock_not_ready', 'mock')
            env.update(DEEPSEEK_BASE_URL=f'http://{HOST}:{ports["mock"]}/v1', DEEPSEEK_API_KEY=MOCK_KEY)
        web_cmd = [node, str(built_cli(source)), '--profile', 'web', '--host', HOST,
                   '--port', str(web_port), '--no-open']
        web_log = base / 'logs' / 'web.log'
        web_log.unlink(missing_ok=True)
        started['web'], proc = spawn(web_cmd, base / 'workspace', env, web_log)
        procs.append(proc)
        if not wait_until(lambda: web_ready(web_port, web_log), START_TIMEOUT, procs):
            raise Failure('web_not_ready', 'web')
        state = {'schema_version': 1, 'run': args.run, 'model_mode': args.model_mode, 'ports': ports,
                 'url': announced_url(web_log, web_port), 'commit': commit, 'started_at': int(time.time()),
                 'processes': started, 'home_dsh_snapshot': home_snapshot()}
        write_json(state_path, state)
        started = {}
        return dict(public_state(state), state='running', reused=False)
    finally:
        for entry in started.values():
            stop(entry)
        lock_path.unlink(missing_ok=True)


def load_state(run):
    state = read_json(run_dir(run) / 'state.json')
    if not state:
        raise Failure('run_not_found', 'state')
    return state


def status(args):
    last = read_json(run_dir(args.run) / 'last-state.json')
    if last and not (run_dir(args.run) / 'state.json').exists():
        result = dict(public_state(last), state='stopped')
        result.pop('url', None)
        return result
    state = load_state(args.run)
    value, running, reachable = status_of(state)
    return dict(public_state(state), state=value, processes_running=running, ports_reachable=reachable)


def smoke(args):
    state = load_state(args.run)
    if status_of(state)[0] != 'running':
        raise Failure('run_not_running', 'state')
    web = state['ports']['web']
    checks = []

    def record(check_id, passed, **extra):
        checks.append(dict(id=check_id, status='pass' if passed else 'fail', **extra))

    try:
        no_token = http_get(web, '/')
        foreign = http_get(web, '/api/', host_header='attacker.example')
        path = state['url'].split(f':{web}', 1)[1]
        token_status, headers = request(web, path)
        cookies = '; '.join(value.split(';', 1)[0] for name, value in headers if name.lower() == 'set-cookie')
        with_cookie = http_get_cookie(web, cookies) if cookies else None
        record('AC-1', no_token in (401, 403) and foreign in (400, 403, 421)
               and token_status in (200, 302, 303) and with_cookie == 200,
               no_token_status=no_token, foreign_host_status=foreign,
               token_url_status=token_status, authenticated_root_status=with_cookie)
    except (OSError, KeyError, IndexError):
        record('AC-1', False, error='http_failed')
    loopback = all(not port_open_on_other(port) for port in state['ports'].values())
    unchanged = home_snapshot() == state['home_dsh_snapshot']
    record('AC-6', loopback and unchanged, loopback_only=loopback, user_dsh_home_unchanged=unchanged)
    result = {'run': args.run, 'checks': checks,
              'not_covered': ['AC-2', 'AC-3', 'AC-4 (browser smoke, next slice)', 'AC-5 (checked by down)']}
    write_json(run_dir(args.run) / 'evidence.json', result)
    if any(check['status'] == 'fail' for check in checks):
        raise Failure('smoke_failed', 'smoke')
    return result


def http_get_cookie(port, cookie):
    return request(port, '/', {'Cookie': cookie})[0]


def port_open_on_other(port):
    """True if the port also answers on a non-loopback local address."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(('192.0.2.1', 9))  # TEST-NET; no packet is sent for UDP connect
            address = probe.getsockname()[0]
    except OSError:
        return False
    if address.startswith('127.'):
        return False
    try:
        with socket.create_connection((address, port), timeout=0.5):
            return True
    except OSError:
        return False


def down(args):
    base = run_dir(args.run)
    state = load_state(args.run)
    stopped = {name: stop(entry) for name, entry in state.get('processes', {}).items()}
    closed = {name: wait_closed(port) for name, port in state['ports'].items()}
    if not all(stopped.values()) or not all(closed.values()):
        raise Failure('stop_failed', 'down')
    result = dict(public_state(state), state='stopped', checks=[{'id': 'AC-5', 'status': 'pass'}])
    result.pop('url', None)
    if args.purge:
        shutil.rmtree(base)
        result['purged'] = True
    else:
        (base / 'state.json').unlink()
        write_json(base / 'last-state.json', state)
    return result


def wait_closed(port, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not port_open(port):
            return True
        time.sleep(0.1)
    return False


def build_parser():
    parser = Parser(prog='dsh-e2e', description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest='command', required=True, parser_class=Parser)
    p = sub.add_parser('prepare', help='verify the pinned submodule, install and build DSH')
    p.add_argument('--skip-install', action='store_true', help='reuse existing node_modules; build only')
    for name in ('up', 'status', 'smoke', 'down'):
        p = sub.add_parser(name)
        p.add_argument('--run', default='default')
        if name == 'up':
            p.add_argument('--port', type=int, default=0)
            p.add_argument('--model-mode', choices=('mock', 'real'), default='mock')
        if name == 'down':
            p.add_argument('--purge', action='store_true')
    return parser


COMMANDS = {'prepare': prepare, 'up': up, 'status': status, 'smoke': smoke, 'down': down}


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] in (['-h'], ['--help']) or (len(argv) == 2 and argv[1] in ('-h', '--help')):
        build_parser().parse_args(argv)
    command = argv[0] if argv and argv[0] in COMMANDS else None
    result = {'schema_version': 1, 'command': command, 'status': 'fail'}
    try:
        args = build_parser().parse_args(argv)
        if getattr(args, 'port', 0) and not 0 < args.port < 65536:
            raise Failure('invalid_arguments', 'arguments')
        result.update(COMMANDS[args.command](args), status='pass')
    except Failure as failure:
        result.update(code=failure.code, stage=failure.stage)
    except (OSError, ValueError, KeyError):
        result.update(code='unexpected_error', stage='internal')
    print(json.dumps(result, sort_keys=True))
    return 0 if result['status'] == 'pass' else 1


if __name__ == '__main__':
    raise SystemExit(main())
