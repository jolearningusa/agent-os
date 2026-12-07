"""Exercise real local listener and control sockets without Hermes dependencies."""

import json
import http.client
import socket
import sys
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import harness_lifecycle as service


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.instance = Path(folder.name)
        (self.instance / 'install-receipt.json').write_text(
            json.dumps({'source_commit': 'synthetic', 'config_sha256': 'synthetic'})
        )
        self.preflight = Mock(return_value={'status': 'pass'})
        self.addCleanup(self.call, 'down')

    def call(self, command, port=0):
        return service.lifecycle(self.instance, command, self.preflight,
                                 {'status': 'fail', 'checks': []}, port)

    def test_start_query_stop_and_repeat(self):
        started = self.call('up')
        self.assertEqual(started['status'], 'pass')
        self.assertEqual(self.call('status')['address'], started['address'])
        self.assertEqual(self.call('up')['pid'], started['pid'])
        self.preflight.assert_called_once()
        state = service.read_state(self.instance)
        self.assertEqual(self.call('down')['state'], 'stopped')
        self.assertFalse(service.healthy(state))
        self.assertEqual(self.call('down')['state'], 'stopped')
        self.assertEqual(self.call('status')['state'], 'stopped')
        self.assertTrue((self.instance / 'install-receipt.json').exists())

    def test_partial_http_request_does_not_block_down(self):
        self.assertEqual(self.call('up')['status'], 'pass')
        state = service.read_state(self.instance)
        with socket.create_connection(('127.0.0.1', state['port']), timeout=1) as client:
            client.sendall(b'GET /health HTTP/1.1\r\nX-Partial: ')
            stop = threading.Event()

            def drip():
                while not stop.wait(0.1):
                    try:
                        client.sendall(b'x')
                    except OSError:
                        return

            thread = threading.Thread(target=drip)
            thread.start()
            try:
                self.assertEqual(self.call('down')['state'], 'stopped')
            finally:
                stop.set()
                thread.join()

    def test_health_identity_cannot_authorize_stop(self):
        self.assertEqual(self.call('up')['status'], 'pass')
        state = service.read_state(self.instance)
        client = http.client.HTTPConnection('127.0.0.1', state['port'], timeout=1)
        self.addCleanup(client.close)
        client.request('GET', '/health')
        health = json.loads(client.getresponse().read())
        self.assertNotIn('stop_token', health)
        self.assertNotEqual(health['launch_id'], state['stop_token'])
        self.assertEqual((self.instance / service.STATE).stat().st_mode & 0o777, 0o600)
        with socket.socket(socket.AF_UNIX) as control:
            control.settimeout(1)
            control.connect(str((self.instance / service.CONTROL).resolve()))
            control.sendall(health['launch_id'].encode())
            self.assertEqual(control.recv(1), b'')
        self.assertEqual(self.call('status')['state'], 'healthy')
        self.assertEqual(self.call('down')['state'], 'stopped')

    def test_occupied_port_preserves_listener_and_allows_retry(self):
        with socket.socket() as occupied:
            occupied.bind(('127.0.0.1', 0))
            occupied.listen()
            port = occupied.getsockname()[1]
            self.assertEqual(self.call('up', port)['status'], 'fail')
            self.assertEqual(service.read_state(self.instance), {'phase': 'stopped'})
            with socket.create_connection(('127.0.0.1', port), timeout=1):
                occupied.accept()[0].close()
        self.assertEqual(self.call('up')['status'], 'pass')

    def test_failed_preflight_publishes_no_service(self):
        self.preflight.return_value = {'status': 'fail', 'checks': [{'name': 'install_integrity'}]}
        failed = self.call('up')
        self.assertEqual(failed['checks'][0]['name'], 'install_integrity')
        self.assertEqual(self.call('status')['state'], 'stopped')

    def test_in_progress_start_cannot_be_overtaken(self):
        with (self.instance / service.LOCK).open('wb') as owner:
            self.assertTrue(service.acquire(owner.fileno()))
            state = self.call('status')
            self.assertEqual((state['status'], state['state']), ('pass', 'starting'))
            for command in ('up', 'down'):
                result = self.call(command)
                self.assertEqual((result['status'], result['state']), ('fail', 'starting'))
                self.assertEqual(result['checks'][0]['code'], 'instance_starting')
            self.preflight.assert_not_called()
        self.assertEqual(self.call('up')['status'], 'pass')

    def test_two_instances_restart_independently_and_preserve_install_files(self):
        with tempfile.TemporaryDirectory() as directory:
            other = Path(directory)

            def invoke(command):
                return service.lifecycle(other, command, self.preflight, {'status': 'fail', 'checks': []})

            files = {}
            for index, instance in enumerate((self.instance, other)):
                receipt = instance / 'install-receipt.json'
                receipt.write_text(json.dumps({'source_commit': 'synthetic', 'config_sha256': str(index)}))
                config = instance / 'effective-config.json'
                config.write_text(json.dumps({'instance': index}))
                files.update({path: path.read_bytes() for path in (receipt, config)})
            try:
                first = self.call('up')
                second = invoke('up')
                self.assertEqual(first['status'], 'pass')
                self.assertEqual(second['status'], 'pass')
                self.assertNotEqual(first['address'], second['address'])
                first_state = service.read_state(self.instance)
                second_state = service.read_state(other)
                self.assertEqual(self.call('down')['state'], 'stopped')
                self.assertFalse(service.healthy(first_state))
                self.assertEqual(invoke('status'), second)
                self.assertEqual(self.call('up')['status'], 'pass')
                self.assertNotEqual(service.read_state(self.instance)['launch_id'], first_state['launch_id'])
                self.assertEqual(invoke('status'), second)
                self.assertEqual(service.read_state(other), second_state)
                for path, before in files.items():
                    self.assertEqual(path.read_bytes(), before)
            finally:
                invoke('down')

    def test_stopping_state_is_distinct_until_owner_releases_lock(self):
        service.publish_state(self.instance, {'launch_id': uuid.uuid4().hex,
                                              'port': 1, 'phase': 'stopping'})
        with (self.instance / service.LOCK).open('wb') as owner:
            self.assertTrue(service.acquire(owner.fileno()))
            observed = self.call('status')
            self.assertEqual((observed['status'], observed['state']), ('pass', 'stopping'))
            self.assertIs(observed['service_running'], False)
            retry = self.call('up')
            self.assertEqual(retry['checks'][0]['code'], 'instance_stopping')
            self.preflight.assert_not_called()
        self.assertEqual(self.call('status')['state'], 'stopped')
        self.assertEqual(self.call('down')['status'], 'pass')
        self.assertEqual(service.read_state(self.instance), {'phase': 'stopped'})

    def test_health_failure_rereads_concurrent_stop_state(self):
        with (self.instance / service.LOCK).open('wb') as owner:
            self.assertTrue(service.acquire(owner.fileno()))
            state = {'launch_id': uuid.uuid4().hex, 'port': 1}
            service.publish_state(self.instance, state)

            def closes_during_request(_):
                service.publish_state(self.instance, {**state, 'phase': 'stopping'})
                return False

            with patch.object(service, 'healthy', side_effect=closes_during_request):
                observed = self.call('status')
            self.assertEqual((observed['status'], observed['state']), ('pass', 'stopping'))

    def test_stale_state_does_not_control_other_instance(self):
        with tempfile.TemporaryDirectory() as directory:
            other = Path(directory)
            (other / 'install-receipt.json').write_bytes(
                (self.instance / 'install-receipt.json').read_bytes()
            )

            def invoke(command):
                return service.lifecycle(other, command, self.preflight, {'status': 'fail', 'checks': []})

            try:
                self.assertEqual(invoke('up')['status'], 'pass')
                (self.instance / service.STATE).write_bytes((other / service.STATE).read_bytes())
                self.assertEqual(self.call('status')['state'], 'stopped')
                self.assertEqual(self.call('down')['state'], 'stopped')
                self.assertEqual(invoke('status')['state'], 'healthy')
            finally:
                invoke('down')
