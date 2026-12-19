import hashlib
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import struct
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import wave

import asr_engine
import helper
import manage_service
import media_resolver
import server


def _make_wav(path: Path, seconds: float = 1.0, rate: int = 16000):
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b'\x00\x00' * int(seconds * rate))


class SubtitleParsingTests(unittest.TestCase):
    def test_vtt_parses_and_deduplicates_rolling_captions(self):
        vtt = (
            'WEBVTT\nKind: captions\nLanguage: zh-Hans\n\n'
            '00:00:01.000 --> 00:00:03.000\n大家好\n\n'
            '00:00:03.000 --> 00:00:05.500\n大家好 今天我们来聊本地语音识别\n\n'
            '00:00:06.000 --> 00:00:09.000\n<c>完全免费</c>而且支持流式输出\n'
        )
        segs = media_resolver.parse_vtt(vtt)
        self.assertEqual(len(segs), 2)
        self.assertEqual(segs[0]['text'], '大家好 今天我们来聊本地语音识别')
        self.assertEqual(segs[1]['text'], '完全免费而且支持流式输出')
        formatted = media_resolver.format_subtitle_segments(segs)
        self.assertIn('[00:01] 大家好 今天我们来聊本地语音识别 完全免费而且支持流式输出', formatted)

    def test_json3_and_bilibili_subtitle_formatting(self):
        j3 = {
            'events': [
                {'tStartMs': 1000, 'dDurationMs': 2000, 'segs': [{'utf8': 'First line '}]},
                {'tStartMs': 18000, 'dDurationMs': 2000, 'segs': [{'utf8': 'Second block after 15s'}]},
            ]
        }
        segs = media_resolver.parse_json3(j3)
        formatted = media_resolver.format_subtitle_segments(segs)
        self.assertIn('[00:01] First line', formatted)
        self.assertIn('[00:18] Second block after 15s', formatted)

        bili = {'body': [{'from': 2.5, 'to': 5.0, 'content': 'B站字幕测试内容'}]}
        self.assertEqual(media_resolver.parse_bili_subtitle(bili)[0]['text'], 'B站字幕测试内容')


class MlxEngineTests(unittest.TestCase):
    def test_chunk_streaming_cancellation_and_idle_unload(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        wav = Path(temp.name) / 'sample.wav'
        _make_wav(wav, seconds=6.0)

        engine = asr_engine.MlxAudioEngine(idle_ttl=0.15)
        calls = []

        class FakeModel:
            def generate(self, audio, language=None, verbose=False):
                calls.append((audio, language))
                return type('Out', (), {'text': '分段识别结果测试'})()

        segments_seen = []
        with patch.object(asr_engine, 'prepare_wav', side_effect=lambda src, dst, ffmpeg_bin=None: _make_wav(dst, seconds=6.0) or dst), \
             patch.object(asr_engine, 'detect_silences', return_value=[3.0]), \
             patch.object(asr_engine, 'plan_chunks', return_value=[(0.0, 3.0), (3.0, 6.0)]), \
             patch.object(engine, '_get_model', return_value=FakeModel()):
            text = engine.transcribe(
                wav,
                language='zh',
                on_segment=lambda seg, ratio: segments_seen.append((seg['timestamp'], ratio)),
            )
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][1], 'Chinese')
        self.assertEqual(segments_seen, [('[00:00]', 0.5), ('[00:03]', 1.0)])
        self.assertIn('[00:03] 分段识别结果测试', text)

        ev = threading.Event()
        ev.set()
        with self.assertRaises(asr_engine.ASRCancelledError):
            engine.transcribe(wav, cancel_event=ev)

        # Verify watchdog unloads model after idle_ttl
        engine._model = FakeModel()
        engine._model_id = 'test'
        engine._last_used = time.monotonic() - 1.0
        engine._start_watchdog()
        time.sleep(0.35)
        self.assertIsNone(engine._model)

    def test_subprocess_worker_isolation_cancel_and_idle_exit(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        tmp = Path(temp.name)
        wav = tmp / 'sample.wav'
        _make_wav(wav, seconds=2.0)

        fake_worker = tmp / 'fake_worker.py'
        fake_worker.write_text(
            'import json, sys, time\n'
            'while True:\n'
            '    line = sys.stdin.readline()\n'
            '    if not line:\n'
            '        break\n'
            '    req = json.loads(line)\n'
            '    if req.get("cmd") == "quit":\n'
            '        print(json.dumps({"ok": True, "quit": True}), flush=True)\n'
            '        break\n'
            '    if req.get("model") == "slow":\n'
            '        time.sleep(5)\n'
            '    print(json.dumps({"ok": True, "text": "子进程识别成功"}), flush=True)\n'
        )

        engine = asr_engine.MlxAudioEngine(idle_ttl=0.25, use_subprocess=True)
        engine._worker_script = fake_worker
        self.addCleanup(engine.unload)

        with patch.object(asr_engine, 'prepare_wav', side_effect=lambda src, dst, ffmpeg_bin=None: _make_wav(dst, seconds=2.0) or dst):
            text = engine.transcribe(wav, language='zh')
        self.assertEqual(text, '[00:00] 子进程识别成功')
        self.assertIsNotNone(engine._proc)
        # Idle TTL automatically terminates the worker subprocess so OS reclaims 100% RAM.
        time.sleep(0.55)
        self.assertIsNone(engine._proc)

        # Cancel mid-chunk terminates the worker immediately.
        cancel_ev = threading.Event()
        threading.Timer(0.15, cancel_ev.set).start()
        with patch.object(asr_engine, 'prepare_wav', side_effect=lambda src, dst, ffmpeg_bin=None: _make_wav(dst, seconds=2.0) or dst):
            with self.assertRaises(asr_engine.ASRCancelledError):
                engine.transcribe(wav, model_id='slow', cancel_event=cancel_ev)
        self.assertIsNone(engine._proc)

    def test_manage_service_build_plist_contract(self):
        plist = manage_service.build_plist(
            Path('/tmp/proj'),
            Path('/tmp/proj/.venv/bin/python'),
            Path('/tmp/data'),
            Path('/tmp/logs/server.log'),
            port=9876,
            idle_ttl=300,
        )
        self.assertEqual(plist['Label'], manage_service.LABEL)
        self.assertEqual(plist['ProgramArguments'], ['/tmp/proj/.venv/bin/python', '-B', '/tmp/proj/server.py', '--port', '9876'])
        self.assertEqual(plist['EnvironmentVariables']['READER_DATA_DIR'], '/tmp/data')
        self.assertEqual(plist['EnvironmentVariables']['READER_ASR_IDLE_TTL'], '300')
        self.assertEqual(plist['EnvironmentVariables']['READER_LOCAL_AUTO_PAIR'], '1')
        self.assertTrue(plist['RunAtLoad'])
        self.assertTrue(plist['KeepAlive'])


class V08ServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.patches = [
            patch.object(server, 'DATA', Path(self.temp.name)),
            patch.object(server, 'JOBS', {}),
            patch.object(server, 'CANCEL_EVENTS', {}),
            patch.object(server, 'JOB_SUBSCRIBERS', {}),
            patch.object(server, 'TOKEN', 'v08-test-token'),
            patch.object(server, 'STOPPING', threading.Event()),
            patch.dict(os.environ, {}, clear=True),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def test_subtitle_first_submission_completes_immediately_and_triggers_auto_summary(self):
        v = {
            'id': 'yt_dQw4w9WgXcQ',
            'platform': 'youtube',
            'title': 'YouTube Demo',
            'author': 'Channel',
            'duration': 120,
            'subtitles': [
                {'start': 0, 'end': 4, 'text': '这是一段足够长的字幕内容，用于测试直接跳过转写。'},
                {'start': 5, 'end': 9, 'text': '无需下载音频也能立刻完成。'},
            ],
        }
        with patch.object(server, 'POOL') as pool, patch.object(server, 'ensure_summary') as auto_sum:
            job = server.submit(v)
        pool.submit.assert_not_called()
        auto_sum.assert_called_once_with('yt_dQw4w9WgXcQ')
        self.assertEqual(job['state'], 'done')
        self.assertEqual(job['transcriptSource'], 'subtitle')
        self.assertTrue((server.DATA / 'yt_dQw4w9WgXcQ.md').is_file())
        self.assertEqual((server.DATA / 'yt_dQw4w9WgXcQ.job.json').stat().st_mode & 0o777, 0o600)

    def test_resummarize_force_styles_and_chunked_map_reduce(self):
        received = []

        class Provider(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                received.append(body)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({'choices': [{'message': {'content': '## 一句话结论\n精简版输出。'}}]}).encode())

        host = ThreadingHTTPServer(('127.0.0.1', 0), Provider)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.server_close)
        self.addCleanup(host.shutdown)

        cfg = server.save_summary_config({
            'enabled': True,
            'provider': 'local',
            'apiUrl': f'http://127.0.0.1:{host.server_port}/v1',
            'model': 'qwen2.5:14b',
            'apiKey': '',
            'allowChunkedSummary': False,
        })
        jid = '7683138238844520570'
        server.JOBS[jid] = {
            'id': jid,
            'state': 'done',
            'transcript': '正常长度测试全文，包含开头和结尾。',
            'summaryState': 'done',
            'summary': '旧总结',
        }
        # Without force=True, done summary returns cached job
        with patch.object(server, 'SUMMARY_POOL') as pool:
            server.submit_summary(jid, cfg['revision'], force=False)
            pool.submit.assert_not_called()
            server.submit_summary(jid, cfg['revision'], force=True, style='concise')
            pool.submit.assert_called_once()

        # Chunked Map-Reduce for >45k chars
        server.JOBS[jid]['transcript'] = ('这是一段详细论证与实验结果。' * 1200 + '\n\n') * 3
        self.assertGreater(len(server.JOBS[jid]['transcript']), 45000)
        res = server.summarize(jid, style='outline', chunked=True)
        self.assertEqual(res['summarySource'], 'chunked-full-transcript')
        self.assertEqual(res['summaryStyle'], 'outline-v1')
        self.assertGreaterEqual(len(received), 3)

    def test_cancel_delete_sse_stream_and_security_hardening(self):
        server.JOBS['yt_abcDEF12345'] = {
            'id': 'yt_abcDEF12345',
            'platform': 'youtube',
            'title': '测试',
            'state': 'running',
            'createdAt': 1,
        }
        server.save_job(server.JOBS['yt_abcDEF12345'])
        (server.DATA / 'yt_abcDEF12345.md').write_text('x')
        (server.DATA / 'yt_abcDEF12345.m4a').write_bytes(b'audio')

        host = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.server_close)
        self.addCleanup(host.shutdown)

        # Reject invalid Host (DNS Rebinding)
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('GET', '/api/health', headers={'Host': 'evil.attacker:8765', 'X-Douyin-Reader-Token': 'v08-test-token'})
        self.assertEqual(c.getresponse().status, 403)
        c.close()

        # Reject DELETE while running
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('DELETE', '/api/jobs/yt_abcDEF12345', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        self.assertEqual(c.getresponse().status, 409)
        c.close()

        # Cancel running job
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('POST', '/api/jobs/yt_abcDEF12345/cancel', body='{}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        self.assertEqual(json.loads(r.read())['state'], 'error')
        c.close()
        self.assertTrue(server.CANCEL_EVENTS['yt_abcDEF12345'].is_set())

        # Serve popup reader-view static assets
        for static_path in ('/reader-view.html', '/reader-view.css', '/reader-view.js'):
            c = HTTPConnection('127.0.0.1', host.server_port)
            c.request('GET', static_path)
            r = c.getresponse()
            self.assertEqual(r.status, 200, static_path)
            r.read()
            c.close()

        # SSE stream returns snapshot event and closes on terminal job
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('GET', '/api/jobs/yt_abcDEF12345/stream', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        sse_body = r.read().decode()
        self.assertIn('event: snapshot', sse_body)
        self.assertIn('yt_abcDEF12345', sse_body)
        c.close()

        # DELETE succeeds once stopped and removes artifacts
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('DELETE', '/api/jobs/yt_abcDEF12345', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        self.assertEqual(c.getresponse().status, 200)
        c.close()
        self.assertFalse((server.DATA / 'yt_abcDEF12345.job.json').exists())
        self.assertFalse((server.DATA / 'yt_abcDEF12345.m4a').exists())

    def test_download_audio_rejects_truncated_and_oversized_cleanly(self):
        v = {'platform': 'douyin', 'audioSources': [{'url': 'https://v26-web.douyinvod.com/a'}]}
        out = server.DATA / 'trunc.m4a'

        class FakeResp:
            headers = {'Content-Length': '500'}
            def __init__(self, chunks):
                self._chunks = iter(chunks)
            def read(self, _n):
                return next(self._chunks, b'')
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        with patch.object(server.urllib.request, 'build_opener') as opener:
            opener.return_value.open.return_value = FakeResp([b'x' * 200, b''])
            with self.assertRaises(ValueError):
                server.download_audio(v, out)
        self.assertFalse(out.exists())
        self.assertEqual(list(server.DATA.glob('trunc.m4a.*.tmp')), [])

        # Permanent >128MB limit must NOT be swallowed into "expired URL" message
        class HugeResp(FakeResp):
            headers = {'Content-Length': str(server.MAX_AUDIO + 1)}
        with patch.object(server.urllib.request, 'build_opener') as opener:
            opener.return_value.open.return_value = HugeResp([])
            with self.assertRaisesRegex(ValueError, '128 MB'):
                server.download_audio(v, out)

    def test_localhost_summary_bypasses_proxies_and_self_port_rejected(self):
        with patch.dict(os.environ, {'HTTP_PROXY': 'http://127.0.0.1:7890', 'HTTPS_PROXY': 'http://127.0.0.1:7890'}):
            opener = server._summary_opener('http://127.0.0.1:11434/v1/chat/completions')
            proxy_handlers = [h for h in opener.handlers if isinstance(h, server.urllib.request.ProxyHandler)]
            self.assertEqual(proxy_handlers, [])
            remote_opener = server._summary_opener('https://api.example.com/v1/chat/completions')
            self.assertTrue([h for h in remote_opener.handlers if isinstance(h, server.urllib.request.ProxyHandler)])
        with self.assertRaisesRegex(ValueError, '自身'):
            server.normalize_endpoint('http://127.0.0.1:8765/v1')

    def test_local_auto_pair_endpoint_enforces_origin_and_header(self):
        host = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.server_close)
        self.addCleanup(host.shutdown)

        def call(method, headers):
            c = HTTPConnection('127.0.0.1', host.server_port)
            c.request(method, '/api/pair', body='{}' if method == 'POST' else None, headers=headers)
            r = c.getresponse()
            body = json.loads(r.read())
            c.close()
            return r.status, body

        code, _ = call('GET', {'X-WVR-Pair': '1'})
        self.assertEqual(code, 404)

        eid = 'a' * 32
        with patch.dict(os.environ, {'READER_LOCAL_AUTO_PAIR': '1', 'READER_ALLOWED_EXTENSION_IDS': eid}):
            code, _ = call('POST', {'Origin': f'chrome-extension://{eid}'})
            self.assertEqual(code, 403)
            code, body = call('GET', {'X-WVR-Pair': '1'})
            self.assertEqual(code, 400)
            self.assertEqual(body['error'], 'origin_required')
            code, _ = call('POST', {'Origin': 'https://evil.example', 'X-WVR-Pair': '1'})
            self.assertEqual(code, 403)
            code, _ = call('POST', {'Origin': 'chrome-extension://' + 'b' * 32, 'X-WVR-Pair': '1'})
            self.assertEqual(code, 403)
            code, body = call('POST', {'Origin': f'chrome-extension://{eid}', 'X-WVR-Pair': '1'})
            self.assertEqual(code, 200)
            self.assertTrue(body['ok'])
            self.assertEqual(body['token'], 'v08-test-token')

    def test_obsidian_discovery_export_folder_picker_and_static_icons(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        tmp = Path(temp.name)
        vault = tmp / 'MyVault'
        clippings = vault / 'Clippings'
        clippings.mkdir(parents=True)
        obs_cfg = tmp / 'obsidian.json'
        obs_cfg.write_text(json.dumps({'vaults': {'v1': {'path': str(vault)}, 'missing': {'path': str(tmp / 'nope')}}}))

        with patch.dict(os.environ, {'READER_OBSIDIAN_CONFIG': str(obs_cfg)}):
            vaults = server.discover_obsidian_vaults()
        self.assertEqual(len(vaults), 1)
        self.assertEqual(vaults[0]['name'], 'MyVault')
        self.assertEqual(vaults[0]['suggestedDir'], str(clippings.resolve()))

        jid = 'yt_dQw4w9WgXcQ'
        server.JOBS[jid] = {
            'id': jid,
            'platform': 'youtube',
            'title': '测试 "Obsidian" 导出',
            'author': 'Author',
            'url': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            'state': 'done',
            'transcript': '[00:00] 完整正文内容。',
            'summaryState': 'done',
            'summary': '## 要点\n![px](https://evil.test/px.png)\n安全正文',
            'createdAt': 1700000000,
        }

        host = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.server_close)
        self.addCleanup(host.shutdown)

        # Icon static route
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('GET', '/icons/icon-32.png')
        r = c.getresponse()
        icon_bytes = r.read()
        c.close()
        self.assertEqual(r.status, 200)
        self.assertEqual(r.getheader('Content-Type'), 'image/png')
        self.assertTrue(icon_bytes.startswith(b'\x89PNG'))

        # Vault discovery endpoint
        with patch.dict(os.environ, {'READER_OBSIDIAN_CONFIG': str(obs_cfg)}):
            c = HTTPConnection('127.0.0.1', host.server_port)
            c.request('GET', '/api/obsidian-vaults', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
            r = c.getresponse()
            self.assertEqual(r.status, 200)
            self.assertEqual(json.loads(r.read())['vaults'][0]['name'], 'MyVault')
            c.close()

        # Export fails 400 when exportDir not configured
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('POST', f'/api/jobs/{jid}/export-obsidian', body='{}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        self.assertEqual(c.getresponse().status, 400)
        c.close()

        # Save exportDir and export
        server.save_summary_config({
            'enabled': False,
            'provider': 'local',
            'apiUrl': 'http://127.0.0.1:11434/v1',
            'model': 'qwen2.5',
            'apiKey': '',
            'exportDir': str(clippings),
        })
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('POST', f'/api/jobs/{jid}/export-obsidian', body='{}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        r = c.getresponse()
        res = json.loads(r.read())
        c.close()
        self.assertEqual(r.status, 200)
        exported_text = Path(res['path']).read_text()
        self.assertTrue(exported_text.startswith('---\n'))
        self.assertIn('tags:\n  - 视频笔记\n  - 影读', exported_text)
        self.assertNotIn('https://evil.test/px.png', exported_text)
        self.assertIn('[00:00] 完整正文内容。', exported_text)

        # Split Obsidian export saves transcript and summary into two separate folders
        transcript_dir = vault / 'Transcripts'
        summary_dir = vault / 'Summaries'
        transcript_dir.mkdir()
        summary_dir.mkdir()
        saved_cfg = server.save_summary_config({
            'enabled': False,
            'provider': 'local',
            'apiUrl': 'http://127.0.0.1:11434/v1',
            'model': 'qwen2.5',
            'apiKey': '',
            'exportSplit': True,
            'exportDir': str(clippings),
            'exportTranscriptDir': str(transcript_dir),
            'exportSummaryDir': str(summary_dir),
        })
        self.assertTrue(saved_cfg['exportSplit'])
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('POST', f'/api/jobs/{jid}/export-obsidian', body='{}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        r = c.getresponse()
        split_res = json.loads(r.read())
        c.close()
        self.assertEqual(r.status, 200)
        self.assertTrue(split_res['split'])
        self.assertEqual(len(split_res['files']), 2)
        t_file = Path(split_res['files'][0]['path'])
        s_file = Path(split_res['files'][1]['path'])
        self.assertEqual(t_file.parent.resolve(), transcript_dir.resolve())
        self.assertEqual(s_file.parent.resolve(), summary_dir.resolve())
        self.assertIn(f'[[{s_file.stem}]]', t_file.read_text())
        self.assertNotIn('## AI 全文总结', t_file.read_text())
        self.assertIn(f'[[{t_file.stem}]]', s_file.read_text())
        self.assertIn('## AI 全文总结', s_file.read_text())
        self.assertNotIn('## 完整文字稿', s_file.read_text())

        # X URL parsing & videoDownloadDir config + video download API
        self.assertEqual(
            media_resolver.infer_platform_from_url('https://x.com/openai/status/1876543210987654321'),
            ('x', 'x_1876543210987654321', 'https://x.com/openai/status/1876543210987654321'),
        )
        self.assertEqual(
            media_resolver.infer_platform_from_url('https://twitter.com/i/web/status/1876543210987654321'),
            ('x', 'x_1876543210987654321', 'https://x.com/i/status/1876543210987654321'),
        )

        # Serve x.js static asset
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('GET', '/x.js')
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        r.read()
        c.close()

        dl_dir = vault / 'Videos'
        dl_dir.mkdir()
        dl_cfg = server.save_summary_config({
            'enabled': False,
            'provider': 'local',
            'apiUrl': 'http://127.0.0.1:11434/v1',
            'model': 'qwen2.5',
            'apiKey': '',
            'videoDownloadDir': str(dl_dir),
        })
        self.assertEqual(Path(dl_cfg['videoDownloadDir']).resolve(), dl_dir.resolve())
        self.assertTrue(dl_cfg['defaultVideoDownloadDir'])

        # Reject SSRF host in bestVideoSources
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request(
            'POST',
            '/api/download-video',
            body=json.dumps({'video': {'id': '7683138238844520570', 'platform': 'douyin', 'bestVideoSources': [{'url': 'https://evil.test/v.mp4'}]}}),
            headers={'X-Douyin-Reader-Token': 'v08-test-token', 'Content-Type': 'application/json'},
        )
        self.assertEqual(c.getresponse().status, 400)
        c.close()

        # Run Douyin direct video download synchronously via mocked stream writer
        def fake_stream(sources, platform, out_path, **_kw):
            Path(out_path).write_bytes(b'0' * 1024)

        with patch.object(server, '_download_media_stream', side_effect=fake_stream):
            req = server._validate_download_video_request({
                'video': {
                    'id': '7683138238844520570',
                    'platform': 'douyin',
                    'title': '测试抖音下载',
                    'bestVideoSources': [{'url': 'https://v26-web.douyinvod.com/hd.mp4'}],
                }
            })
            server.VIDEO_DOWNLOADS[req['id']] = {'id': req['id'], 'state': 'queued'}
            server._run_video_download(req)
            self.assertEqual(server.VIDEO_DOWNLOADS[req['id']]['state'], 'done')
            self.assertEqual(Path(server.VIDEO_DOWNLOADS[req['id']]['path']).parent.resolve(), dl_dir.resolve())

        # Run Bilibili DASH muxing via mocked stream writer + ffmpeg
        def fake_ffmpeg(cmd, **_kw):
            Path(cmd[-1]).write_bytes(b'1' * 2048)
            return type('R', (), {'returncode': 0, 'stderr': ''})()

        with patch.object(server, '_download_media_stream', side_effect=fake_stream), \
             patch.object(server.shutil, 'which', return_value='/opt/homebrew/bin/ffmpeg'), \
             patch.object(server.subprocess, 'run', side_effect=fake_ffmpeg):
            req = server._validate_download_video_request({
                'video': {
                    'id': 'bili_BV1AwbV6nEaF_101',
                    'platform': 'bilibili',
                    'title': '测试B站下载',
                    'dashVideoSources': [{'url': 'https://upos.bilivideo.com/v.m4s'}],
                    'bestAudioSources': [{'url': 'https://upos.bilivideo.com/a.m4s'}],
                }
            })
            server.VIDEO_DOWNLOADS[req['id']] = {'id': req['id'], 'state': 'queued'}
            server._run_video_download(req)
            self.assertEqual(server.VIDEO_DOWNLOADS[req['id']]['state'], 'done')
            self.assertTrue(Path(server.VIDEO_DOWNLOADS[req['id']]['path']).name.endswith('.mp4'))

        # Run X and YouTube downloads via mocked yt-dlp
        def fake_ytdlp(url, out_path, **_kw):
            Path(out_path).write_bytes(b'2' * 512)
            return Path(out_path)

        with patch.object(server.media_resolver, 'download_video_ytdlp', side_effect=fake_ytdlp):
            for vid, plat, url in (
                ('yt_abcDEF12345', 'youtube', 'https://www.youtube.com/watch?v=abcDEF12345'),
                ('x_1876543210987654321', 'x', 'https://x.com/openai/status/1876543210987654321'),
            ):
                req = server._validate_download_video_request({'video': {'id': vid, 'platform': plat, 'url': url, 'title': f'测试{plat}'}})
                server.VIDEO_DOWNLOADS[vid] = {'id': vid, 'state': 'queued'}
                server._run_video_download(req)
                self.assertEqual(server.VIDEO_DOWNLOADS[vid]['state'], 'done')
                c = HTTPConnection('127.0.0.1', host.server_port)
                c.request('GET', f'/api/download-video/{vid}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
                r = c.getresponse()
                self.assertEqual(r.status, 200)
                self.assertEqual(json.loads(r.read())['state'], 'done')
                c.close()

        # _run_cancellable drains large stdout (>128 KB) without pipe deadlock
        import sys
        seen_lines = []
        big_out = media_resolver._run_cancellable(
            [sys.executable, '-c', 'for i in range(4000): print("WVR_LINE_" + str(i) + "_" + "x"*40)'],
            timeout=10,
            on_line=seen_lines.append,
        )
        self.assertEqual(big_out.returncode, 0)
        self.assertEqual(len(seen_lines), 4000)

        # Progress parser extracts percent, bytes, speed, ETA, and message
        events = []
        handler = media_resolver._make_ytdlp_line_handler(events.append, stage_prefix='正在下载音轨')
        handler('[twitter] 2130652859968733561: Downloading GraphQL JSON')
        handler('WVR_PROG| 42.3%|13107200|30982144|NA|2097152|8|NA|NA')
        self.assertEqual(events[0]['stage'], 'resolving')
        self.assertEqual(events[-1]['percent'], 42.3)
        self.assertIn('42%', events[-1]['message'])
        self.assertIn('MB/s', events[-1]['message'])

        # Cancel endpoint and reveal-file path restriction
        server.VIDEO_DOWNLOADS['x_1876543210987654321']['state'] = 'running'
        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('POST', '/api/download-video/x_1876543210987654321/cancel', body='{}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        self.assertTrue(server.DOWNLOAD_CANCEL_EVENTS['x_1876543210987654321'].is_set())
        r.read()
        c.close()

        c = HTTPConnection('127.0.0.1', host.server_port)
        c.request('POST', '/api/reveal-file', body=json.dumps({'path': '/etc/hosts'}), headers={'X-Douyin-Reader-Token': 'v08-test-token', 'Content-Type': 'application/json'})
        r = c.getresponse()
        self.assertEqual(r.status, 400)
        r.read()
        c.close()

        server.VIDEO_DOWNLOADS.clear()
        server.DOWNLOAD_CANCEL_EVENTS.clear()

        # Folder picker endpoint (selected & cancelled)
        with patch.object(server.subprocess, 'run') as mock_run:
            mock_run.return_value = type('R', (), {'returncode': 0, 'stdout': str(clippings) + '\n', 'stderr': ''})()
            c = HTTPConnection('127.0.0.1', host.server_port)
            c.request('POST', '/api/pick-folder', body='{}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
            r = c.getresponse()
            self.assertEqual(json.loads(r.read())['path'], str(clippings.resolve()))
            c.close()

            mock_run.return_value = type('R', (), {'returncode': 1, 'stdout': '', 'stderr': 'execution error: User canceled. (-128)'})()
            c = HTTPConnection('127.0.0.1', host.server_port)
            c.request('POST', '/api/pick-folder', body='{}', headers={'X-Douyin-Reader-Token': 'v08-test-token'})
            r = c.getresponse()
            self.assertTrue(json.loads(r.read())['cancelled'])
            c.close()

    def test_helper_uninstall_preserves_status_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch.object(helper, 'SUPPORT', root), \
                 patch.object(helper, 'DATA', root / 'data'), \
                 patch.object(helper, 'CONFIG', root / 'helper.json'), \
                 patch.object(helper, 'MANIFEST', root / 'NativeMessagingHosts/h.json'), \
                 patch.object(helper, 'LOG', root / 'logs/service.log'), \
                 patch.object(helper, 'stop_service'):
                res = helper.uninstall()
                self.assertTrue(res['ok'])
                self.assertFalse(res['installed'])
                for key in ('transcriptionAvailable', 'ffmpegAvailable', 'dataPath', 'logPath'):
                    self.assertIn(key, res)


if __name__ == '__main__':
    unittest.main()
