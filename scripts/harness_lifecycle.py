"""Own a loopback health listener for a verified synthetic Harness instance."""

import fcntl
import http.client
import json
import os
import select
import socket
import subprocess
import sys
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


def serve(instance, launch_id, port, lock_fd):
    os.umask(0o077)
    os.fstat(lock_fd)  # The inherited descriptor holds the instance lock.
    with HealthServer(('127.0.0.1', port), HealthHandler) as server, socket.socket(socket.AF_UNIX) as control:
        server.launch_id = launch_id
        control.bind(CONTROL)
        try:
            control.listen(2)
            receipt = json.loads((instance / 'install-receipt.json').read_text())
            state = {'launch_id': launch_id, 'port': server.server_port, 'pid': os.getpid(),
                     'source_commit': receipt['source_commit'], 'config_sha256': receipt['config_sha256']}
            next_state = instance / 'lifecycle.next.json'
            next_state.write_text(json.dumps(state))
            next_state.replace(instance / STATE)
            while True:
                readable, _, _ = select.select([control, server], [], [])
                if control in readable:
                    client, _ = control.accept()
                    with client:
                        client.settimeout(1)
                        try:
                            with client.makefile('rb') as stream:
                                if stream.read(32) == launch_id.encode():
                                    return
                        except OSError:
                            pass
                if server in readable:
                    server.handle_request()
        finally:
            (instance / STATE).unlink(missing_ok=True)
            (instance / CONTROL).unlink(missing_ok=True)


def read_state(instance):
    state = json.loads((instance / STATE).read_text())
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


def query(instance, result, launch_id=None):
    state = read_state(instance)
    if (launch_id is not None and state['launch_id'] != launch_id) or not healthy(state):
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


def start(instance, fd, preflight, result, port):
    if not acquire(fd):
        return query(instance, result)
    for name in [STATE, CONTROL, 'lifecycle.next.json']:
        (instance / name).unlink(missing_ok=True)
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
                ready = True
                return response
        raise ValueError('startup_failed')
    finally:
        if not ready:
            if child.poll() is None:
                child.kill()
            child.wait()
            for name in [STATE, CONTROL, 'lifecycle.next.json']:
                (instance / name).unlink(missing_ok=True)


def stop(instance, fd, result):
    if not acquire(fd):
        state = read_state(instance)
        # Relative socket path avoids macOS sockaddr_un length limits.
        previous = Path.cwd()
        try:
            os.chdir(instance)
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(1)
                client.connect(CONTROL)
                client.sendall(state['launch_id'].encode())
        finally:
            os.chdir(previous)
        deadline = time.monotonic() + 5
        while not acquire(fd):
            if time.monotonic() >= deadline:
                raise ValueError('shutdown_timeout')
            time.sleep(0.05)
    for name in [STATE, CONTROL, 'lifecycle.next.json']:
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
                return query(instance, result)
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
