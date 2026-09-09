import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import server


class SummarySettingsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        for p in [patch.object(server, 'DATA', Path(temp.name)), patch.object(server, 'JOBS', {}),
                  patch.object(server, 'TOKEN', 'test-token'), patch.dict(server.os.environ, {}, clear=True)]:
            p.start(); self.addCleanup(p.stop)
        self.draft = dict(enabled=True, provider='custom', apiUrl='https://model.example/v1', model='test-model', apiKey='fixture-secret')

    def test_save_is_private_roundtrips_without_request_or_secret_in_public_view(self):
        with patch.object(server, 'model_request') as model:
            result = server.save_summary_config(self.draft)
            model.assert_not_called()
        self.assertTrue(result['configured']); self.assertTrue(result['hasKey'])
        self.assertNotIn('fixture-secret', json.dumps(result))
        path = server.DATA / 'summary-config.json'
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(path.read_text())['apiKey'], 'fixture-secret')
        self.assertEqual(server.summary_config()[0], 'https://model.example/v1/chat/completions')

    def test_blank_key_preserves_only_same_endpoint_and_rotation_works(self):
        server.save_summary_config(self.draft)
        server.save_summary_config({**self.draft, 'apiUrl': 'https://model.example/v1/chat/completions', 'apiKey': '', 'model': 'next'})
        self.assertEqual(server.load_summary_config()['apiKey'], 'fixture-secret')
        with self.assertRaisesRegex(ValueError, '旧密钥'):
            server.save_summary_config({**self.draft, 'apiUrl': 'https://another.example', 'apiKey': ''})
        server.save_summary_config({**self.draft, 'apiUrl': 'https://another.example', 'apiKey': 'new-key'})
        self.assertEqual(server.load_summary_config()['apiKey'], 'new-key')

    def test_clear_key_disables_even_when_environment_has_a_fallback(self):
        server.save_summary_config(self.draft)
        with patch.dict(server.os.environ, {'SUMMARY_API_URL': 'https://env.example/v1', 'SUMMARY_MODEL': 'env', 'SUMMARY_API_KEY': 'env-key'}):
            result = server.save_summary_config({**self.draft, 'enabled': False, 'clearKey': True, 'apiKey': ''})
            self.assertFalse(result['hasKey']); self.assertFalse(result['configured'])
            self.assertNotIn('fixture-secret', (server.DATA / 'summary-config.json').read_text())
            with self.assertRaisesRegex(ValueError, '尚未配置'): server.summary_config()

    def test_invalid_inputs_cannot_persist_credentials_or_unsafe_urls(self):
        for extra in [{'apiUrl': 'http://remote.example/v1'}, {'apiUrl': 'https://key@example.com/v1'},
                      {'apiUrl': 'https://example.com/v1?api_key=secret'}, {'apiUrl': 'https://example.com/#secret'},
                      {'apiKey': 'key\r\nInjected: value'}, {'model': []}, {'enabled': 'true'}, {'provider': 'unknown'}]:
            with self.subTest(extra=extra), self.assertRaises(ValueError): server.save_summary_config({**self.draft, **extra})
        self.assertFalse((server.DATA / 'summary-config.json').exists())

    def test_ark_requires_key_but_local_compatible_server_can_be_keyless(self):
        with self.assertRaisesRegex(ValueError, 'API Key'):
            server.save_summary_config({**self.draft, 'provider': 'ark', 'apiKey': ''})
        server.save_summary_config({**self.draft, 'apiUrl': 'http://localhost:11434/v1', 'apiKey': ''})
        self.assertTrue(server.public_summary_config()['configured'])

    def test_test_connection_sends_only_fixed_prompt_and_never_saves_draft(self):
        received = []
        class Provider(BaseHTTPRequestHandler):
            def log_message(self, *args): pass
            def do_POST(self):
                received.append((self.path, json.loads(self.rfile.read(int(self.headers['Content-Length']))), self.headers.get('Authorization')))
                self.send_response(200); self.end_headers()
                self.wfile.write(json.dumps({'choices': [{'message': {'content': '连接成功'}}]}).encode())
        host = ThreadingHTTPServer(('127.0.0.1', 0), Provider)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.server_close); self.addCleanup(host.shutdown)
        result = server.test_summary_config({**self.draft, 'enabled': False, 'apiUrl': f'http://127.0.0.1:{host.server_port}/v1'})
        self.assertTrue(result['ok']); self.assertFalse((server.DATA / 'summary-config.json').exists())
        self.assertEqual(received[0][0], '/v1/chat/completions')
        self.assertEqual(received[0][1]['messages'], [{'role': 'user', 'content': '请只回复：连接成功。'}])
        self.assertEqual(received[0][2], 'Bearer fixture-secret')

    def test_queued_summary_captures_configuration_and_rejects_stale_ui(self):
        first = server.save_summary_config(self.draft)
        id = '7683138238844520570'
        server.JOBS[id] = {'id': id, 'state': 'done', 'transcript': '完整文字稿'}
        with patch.object(server, 'SUMMARY_POOL') as pool:
            server.submit_summary(id, first['revision'])
            captured = pool.submit.call_args.args[2]
            server.save_summary_config({**self.draft, 'apiKey': 'new-key', 'apiUrl': 'https://new.example/v1'})
            self.assertEqual(captured['apiKey'], 'fixture-secret')
            self.assertEqual(captured['apiUrl'], 'https://model.example/v1/chat/completions')
            with self.assertRaisesRegex(ValueError, '配置已改变'): server.submit_summary(id, first['revision'])
            pool.submit.assert_called_once()
        self.assertNotIn('fixture-secret', next(server.DATA.glob('*.job.json')).read_text())

    def test_config_api_is_authenticated_and_never_echoes_key(self):
        host = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.server_close); self.addCleanup(host.shutdown)
        def req(path, body=None, token='test-token'):
            c = HTTPConnection('127.0.0.1', host.server_port)
            c.request('POST' if body is not None else 'GET', path, json.dumps(body) if body else None,
                      {'X-Douyin-Reader-Token': token})
            r = c.getresponse(); raw = r.read(); c.close(); return r.status, raw
        for path in ['/api/summary-config', '/api/summary-test']:
            self.assertEqual(req(path, self.draft, '')[0], 401)
        self.assertEqual(req('/api/summary-config', self.draft)[0], 200)
        for path in ['/api/summary-config', '/api/health']:
            code, raw = req(path)
            self.assertEqual(code, 200); self.assertNotIn(b'fixture-secret', raw)
        self.assertEqual(req('/data/summary-config.json')[0], 404)

    def test_provider_errors_are_actionable_without_leaking_upstream_body(self):
        from urllib.error import HTTPError
        for code, message in [(401, 'API Key'), (404, '模型'), (429, '额度')]:
            with patch.object(server.urllib.request, 'build_opener') as opener:
                opener.return_value.open.side_effect = HTTPError('https://example.test/?key=SECRET', code, 'SECRET', {}, None)
                with self.assertRaisesRegex(ValueError, message) as exc:
                    server.model_request(server.require_summary_config(self.draft), [])
                self.assertNotIn('SECRET', str(exc.exception))

    def test_corrupt_file_does_not_fall_back_to_environment(self):
        (server.DATA / 'summary-config.json').write_text('broken')
        with patch.dict(server.os.environ, {'SUMMARY_API_URL': 'https://env.example/v1', 'SUMMARY_MODEL': 'env'}):
            self.assertFalse(server.public_summary_config()['configured'])
            with self.assertRaises(ValueError): server.summary_config()

    def test_reasoning_only_probe_confirms_connection_but_is_not_saved_as_summary(self):
        response={'choices': [{'message': {'content': '', 'reasoning_content': 'fixture reasoning'}, 'finish_reason': 'length'}]}
        with patch.object(server.urllib.request, 'build_opener') as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value=json.dumps(response).encode()
            self.assertEqual(server.model_request(server.require_summary_config(self.draft), [], test=True), '连接成功')
            with self.assertRaisesRegex(ValueError, '长度限制'):
                server.model_request(server.require_summary_config(self.draft), [])

    def test_truncated_summary_is_not_accepted_as_complete(self):
        response={'choices': [{'message': {'content': 'only half the answer'}, 'finish_reason': 'length'}]}
        with patch.object(server.urllib.request, 'build_opener') as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value=json.dumps(response).encode()
            with self.assertRaisesRegex(ValueError, '不完整'):
                server.model_request(server.require_summary_config(self.draft), [])
