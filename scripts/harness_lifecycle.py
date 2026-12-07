"""Own a loopback health listener for a verified synthetic Harness instance."""

import fcntl
import http.client
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

STATE = 'lifecycle.json'
CONTROL = 'lifecycle.sock'
LOCK = 'lifecycle.lock'


class HealthHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path != '/health':
            self.send_error(404)
            return
        data = json.dumps({'launch_id': self.server.launch_id, 'status': 'healthy'}).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class HealthServer(HTTPServer):
    def get_request(self):
        client, address = super().get_request()
        client.settimeout(1)
        return client, address


def publish_state(instance, state):
    with tempfile.NamedTemporaryFile(mode='w', dir=instance, prefix='.lifecycle-', delete=False) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(state, stream)
            stream.close()
            temporary.replace(instance / STATE)
        finally:
            temporary.unlink(missing_ok=True)


def serve(instance, launch_id, port, lock_fd):
    os.umask(0o077)
    os.fstat(lock_fd)  # The inherited descriptor holds the instance lock.
    with HealthServer(('127.0.0.1', port), HealthHandler) as server, socket.socket(socket.AF_UNIX) as control:
        server.launch_id = launch_id
        control.bind(CONTROL)
        try:
            control.listen(2)
            stop_token = secrets.token_hex(16)
            receipt = json.loads((instance / 'install-receipt.json').read_text())
            state = {'launch_id': launch_id, 'stop_token': stop_token, 'port': server.server_port, 'pid': os.getpid(),
                     'source_commit': receipt['source_commit'], 'config_sha256': receipt['config_sha256']}
            publish_state(instance, state)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            while True:
                client, _ = control.accept()
                with client:
                    client.settimeout(1)
                    try:
                        with client.makefile('rb') as stream:
                            accepted = secrets.compare_digest(stream.read(32), stop_token.encode())
                    except OSError:
                        continue
                    if accepted:
                        publish_state(instance, {**state, 'phase': 'stopping'})
                        return
        finally:
            (instance / CONTROL).unlink(missing_ok=True)


def read_state(instance):
    state = json.loads((instance / STATE).read_text())
    if state in ({'phase': 'starting'}, {'phase': 'stopped'}):
        return state
    if (type(state['port']) is not int or not 1 <= state['port'] <= 65535
            or uuid.UUID(state['launch_id']).hex != state['launch_id']):
        raise ValueError('invalid_lifecycle_state')
    return state


def healthy(state):
    client = http.client.HTTPConnection('127.0.0.1', state['port'], timeout=1)
    try:
        client.request('GET', '/health')
        response = client.getresponse()
        body = response.read(1024)
        return response.status == 200 and json.loads(body) == {
            'launch_id': state['launch_id'], 'status': 'healthy'}
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        client.close()


def query(instance, result, launch_id=None, *, observe=False):
    state = read_state(instance)
    if launch_id is not None and state.get('launch_id') != launch_id:
        raise ValueError('unhealthy_instance')
    if state.get('phase') in ('starting', 'stopping', 'stopped'):
        return transition(result, state['phase'], observe=observe)
    if not healthy(state):
        latest = read_state(instance)
        if latest.get('phase') in ('stopping', 'stopped'):
            return transition(result, latest['phase'], observe=observe)
        raise ValueError('unhealthy_instance')
    result.update(status='pass', service_running=True, state='healthy', pid=state['pid'],
                  source_commit=state['source_commit'], config_sha256=state['config_sha256'],
                  address=f"http://127.0.0.1:{state['port']}/health")
    return result


def acquire(fd):
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return False
    return True


def transition(result, phase, *, observe=False):
    result.update(state=phase, service_running=False)
    if observe:
        result['status'] = 'pass'
    else:
        result['checks'].append({'name': 'lifecycle', 'status': 'fail', 'code': 'instance_' + phase})
    return result


def start(instance, fd, preflight, result, port):
    if not acquire(fd):
        try:
            return query(instance, result)
        except FileNotFoundError:
            return transition(result, 'starting')
    for name in [CONTROL, 'lifecycle.next.json']:
        (instance / name).unlink(missing_ok=True)
    publish_state(instance, {'phase': 'starting'})
    checked = preflight()
    if checked['status'] != 'pass':
        result['checks'] = checked['checks']
        return result
    launch_id = uuid.uuid4().hex
    child = subprocess.Popen(
        [sys.executable, '-I', '-B', __file__, launch_id, str(port), str(fd)],
        cwd=instance, env={'PATH': os.defpath}, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, pass_fds=(fd,), start_new_session=True,
    )
    ready = False
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and child.poll() is None:
            try:
                response = query(instance, result, launch_id)
            except (OSError, ValueError):
                time.sleep(0.05)
            else:
                threading.Thread(target=child.wait, daemon=True).start()
                ready = response['status'] == 'pass'
                return response
        raise ValueError('startup_failed')
    finally:
        if not ready:
            if child.poll() is None:
                child.kill()
            child.wait()
            for name in [CONTROL, 'lifecycle.next.json']:
                (instance / name).unlink(missing_ok=True)
            publish_state(instance, {'phase': 'stopped'})


def stop(instance, fd, result):
    if not acquire(fd):
        try:
            state = read_state(instance)
        except FileNotFoundError:
            return transition(result, 'starting')
        # Relative socket path avoids macOS sockaddr_un length limits.
        if state.get('phase') == 'starting':
            return transition(result, 'starting')
        if state.get('phase') not in ('stopping', 'stopped'):
            previous = Path.cwd()
            try:
                os.chdir(instance)
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(1)
                    client.connect(CONTROL)
                    client.sendall(uuid.UUID(hex=state['stop_token']).hex.encode())
            finally:
                os.chdir(previous)
        deadline = time.monotonic() + 5
        while not acquire(fd):
            if time.monotonic() >= deadline:
                raise ValueError('shutdown_timeout')
            time.sleep(0.05)
    publish_state(instance, {'phase': 'stopped'})
    for name in [CONTROL, 'lifecycle.next.json']:
        (instance / name).unlink(missing_ok=True)
    result.update(status='pass', service_running=False, state='stopped')
    return result


def lifecycle(instance, command, preflight, result, port=0):
    try:
        fd = os.open(instance / LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            if command == 'status':
                if acquire(fd):
                    result.update(status='pass', service_running=False, state='stopped')
                    return result
                try:
                    return query(instance, result, observe=True)
                except FileNotFoundError:
                    return transition(result, 'starting', observe=True)
                except ValueError:
                    if acquire(fd):
                        return transition(result, 'stopped', observe=True)
                    raise
            if command == 'up':
                return start(instance, fd, preflight, result, port)
            return stop(instance, fd, result)
        finally:
            os.close(fd)
    except (OSError, ValueError, KeyError, TypeError):
        result['checks'].append({'name': 'lifecycle', 'status': 'fail', 'code': command + '_failed'})
        return result


if __name__ == '__main__':
    serve(Path.cwd(), sys.argv[1], int(sys.argv[2]), int(sys.argv[3]))
