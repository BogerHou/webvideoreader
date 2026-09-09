import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class ServerTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        p=patch.object(server, 'DATA', Path(temp.name)); p.start(); self.addCleanup(p.stop)

    def test_cdn_allowlist(self):
        for url in ['http://127.0.0.1:8080/secret', 'https://evil-douyinvod.com/a',
                    'https://v.douyinvod.com.evil.test/a', 'https://user:pass@v.douyinvod.com/a',
                    'file:///etc/passwd', 'https://v.douyinvod.com:8443/a']:
            with self.subTest(url=url), self.assertRaises(ValueError):
                server.check_media_url(url)
        self.assertEqual(server.check_media_url('https://v26-web.douyinvod.com/a'), 'https://v26-web.douyinvod.com/a')

    def test_mlx_logs_before_json(self):
        fixture='Found 1 safetensor files\nLoading model\n'+json.dumps({'status':'ok','projectId':'p102'})
        self.assertEqual(server.parse_cli_output(fixture)['projectId'], 'p102')
        with self.assertRaises(ValueError):
            server.parse_cli_output('some logs {"status":"ok"} garbage')

    def test_duplicate_jobs_do_not_run_the_model_again(self):
        v={'id':'7683138238844520570','title':'测试','duration':9,'audioSources':[{'url':'https://v26-web.douyinvod.com/a'}]}
        with tempfile.TemporaryDirectory() as directory, patch.object(server,'DATA',Path(directory)), patch.object(server,'JOBS',{}), patch.object(server,'POOL') as pool:
            a=server.submit(v)
            b=server.submit(v)
            self.assertEqual(a['id'],b['id'])
            pool.submit.assert_called_once()

    def test_summary_without_configuration_does_not_make_requests(self):
        with patch.dict(server.os.environ,{},clear=True), patch.object(server.urllib.request,'urlopen') as request:
            with self.assertRaisesRegex(ValueError,'尚未配置'):
                server.summarize('7683138238844520570')
            request.assert_not_called()

    def test_invalid_video_ids_and_missing_audio(self):
        for v in [None,{}, {'id':'../../passwd'}, {'id':'7683138238844520570','audioSources':[]}]:
            with self.assertRaises(ValueError):
                server.validate_video(v)

class IntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.patches=[patch.object(server,'DATA',Path(self.temp.name)),patch.object(server,'JOBS',{}),patch.object(server,'TOKEN','local-test-token')]
        for p in self.patches:p.start()
        self.addCleanup(self.temp.cleanup)
        for p in self.patches:self.addCleanup(p.stop)

    def job(self, **extra):
        job={'id':'7683138238844520570','title':'当前视频','state':'done','transcript':'[00:00] 开头内容。\n'+('中间观点。'*1000)+'\n最后一条重要限制。','createdAt':1,**extra}
        server.JOBS[job['id']]=job
        return job

    def test_summary_http_sends_full_transcript_and_records_provenance(self):
        from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
        import threading,hashlib
        received=[]
        class Model(BaseHTTPRequestHandler):
            def log_message(self,*args):pass
            def do_POST(self):
                received.append((json.loads(self.rfile.read(int(self.headers['Content-Length']))),self.headers.get('Authorization')))
                self.send_response(200);self.end_headers()
                self.wfile.write(json.dumps({'choices':[{'message':{'content':'测试响应：覆盖开头和最后的限制。'}}]},ensure_ascii=False).encode())
        host=ThreadingHTTPServer(('127.0.0.1',0),Model)
        thread=threading.Thread(target=host.serve_forever,daemon=True);thread.start()
        self.addCleanup(host.server_close);self.addCleanup(host.shutdown)
        job=self.job(nativeSummary='这个字段不能作为总结输入')
        with patch.dict(server.os.environ,{'SUMMARY_API_URL':f'http://127.0.0.1:{host.server_port}/chat/completions','SUMMARY_MODEL':'fixture-only','SUMMARY_API_KEY':'test-key'},clear=True):
            result=server.summarize(job['id'])
        self.assertEqual(received[0][0]['messages'][1]['content'].split('\n\n',1)[1],job['transcript'])
        self.assertEqual(received[0][1],'Bearer test-key')
        self.assertNotIn(job['nativeSummary'],str(received[0][0]))
        self.assertEqual(result['summaryInputSha256'],hashlib.sha256(job['transcript'].encode()).hexdigest())
        self.assertEqual(result['summarySource'],'full-transcript')

    def test_summary_rejects_invalid_responses_and_oversized_inputs(self):
        job=self.job()
        for value in [{},{'choices':[]},{'choices':[{'message':{'content':None}}]},{'choices':[{'message':{'content':' '}}]}]:
            with self.subTest(value=value),patch.dict(server.os.environ,{'SUMMARY_API_URL':'http://127.0.0.1:9999/v1','SUMMARY_MODEL':'fixture'},clear=True),patch.object(server.urllib.request,'build_opener') as opener:
                opener.return_value.open.return_value.__enter__.return_value.read.return_value=json.dumps(value).encode()
                with self.assertRaises(ValueError):server.summarize(job['id'])
        job['transcript']='a'*45001
        with patch.dict(server.os.environ,{'SUMMARY_API_URL':'http://127.0.0.1:9999/v1','SUMMARY_MODEL':'fixture'},clear=True),patch.object(server.urllib.request,'build_opener') as opener:
            with self.assertRaisesRegex(ValueError,'未截断'):server.summarize(job['id'])
            opener.assert_not_called()

    def test_summary_queue_deduplicates_without_rebilling_and_persists(self):
        job=self.job()
        with patch.dict(server.os.environ,{'SUMMARY_API_URL':'http://127.0.0.1:9999/v1','SUMMARY_MODEL':'fixture'},clear=True),patch.object(server,'SUMMARY_POOL') as pool:
            server.submit_summary(job['id']);server.submit_summary(job['id']);pool.submit.assert_called_once()
        self.assertEqual(json.loads((server.DATA/f"{job['id']}.job.json").read_text())['summaryState'],'queued')

    def test_restart_preserves_done_transcripts_and_marks_interrupted_tasks(self):
        done=self.job(summaryState='running');server.save_job(done)
        broken=self.job(id='7682056195934358827',state='running');server.save_job(broken)
        server.JOBS.clear();server.initialize()
        self.assertEqual(server.JOBS[done['id']]['transcript'],done['transcript'])
        self.assertEqual(server.JOBS[done['id']]['summaryState'],'error')
        self.assertEqual(server.JOBS[broken['id']]['state'],'error')
        self.assertEqual(json.loads((server.DATA/f"{broken['id']}.job.json").read_text())['state'],'error')

    def test_api_auth_origins_static_data_and_bad_requests(self):
        from http.client import HTTPConnection
        import threading
        host=server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler)
        threading.Thread(target=host.serve_forever,daemon=True).start()
        self.addCleanup(host.server_close);self.addCleanup(host.shutdown)
        def req(path,token='',origin=None,body=None):
            c=HTTPConnection('127.0.0.1',host.server_port)
            h={'X-Douyin-Reader-Token':token}
            if origin:h['Origin']=origin
            c.request('GET' if body is None else 'POST',path,body=body,headers=h)
            r=c.getresponse();data=r.read();c.close();return r.status,data
        self.assertEqual(req('/api/health')[0],401)
        self.assertEqual(req('/api/health','local-test-token','https://evil.example')[0],401)
        self.assertEqual(req('/api/health','local-test-token','chrome-extension://'+'a'*32)[0],200)
        self.assertEqual(req('/data/token.txt','local-test-token')[0],404)
        self.assertEqual(req('/api/jobs','local-test-token',body='[]')[0],400)
        self.assertEqual(req('/api/jobs','local-test-token',body='{')[0],400)
        with patch.dict(server.os.environ,{'SUMMARY_API_URL':'https://example.test/v1'},clear=True):
            code,data=req('/api/health','local-test-token');self.assertFalse(json.loads(data)['summaryConfigured'])

    def test_video_fallback_uses_same_cdn_and_extracts_local_audio(self):
        if not server.shutil.which('ffmpeg'):self.skipTest('ffmpeg not installed')
        import wave,math,struct
        v={'id':'7682056195934358827','duration':2,'videoSources':[{'url':'https://v26-web.douyinvod.com/current.mp4'}]}
        clean=server.validate_video(v);self.assertEqual(clean['mediaKind'],'video')
        self.job(id=v['id'],state='queued')
        def download(video,path):
            self.assertEqual(video['audioSources'][0]['url'],v['videoSources'][0]['url'])
            with wave.open(str(path),'wb') as w:
                w.setnchannels(1);w.setsampwidth(2);w.setframerate(16000)
                w.writeframes(b''.join(struct.pack('<h',int(1000*math.sin(i/10))) for i in range(32000)))
        def cli(*args,**kwargs):
            if args[0]=='transcribe':
                self.assertTrue(Path(args[1]).exists());self.assertGreater(Path(args[1]).stat().st_size,100)
                raise ValueError('fixture stops before real ASR')
        with patch.object(server,'download_audio',side_effect=download),patch.object(server,'cli',side_effect=cli):server.process(clean)
        self.assertEqual(server.JOBS[v['id']]['error'],'fixture stops before real ASR')
        self.assertFalse((server.DATA/f"{v['id']}.source.mp4").exists())

    def test_signed_media_urls_are_not_persisted(self):
        v={'id':'7682056195934358827','duration':2,'audioSources':[{'url':'https://v26-web.douyinvod.com/current?signature=secret'}]}
        with patch.object(server,'POOL'):server.submit(v)
        self.assertNotIn('signature',next(server.DATA.glob('*.job.json')).read_text())

    def test_summary_worker_persists_success_and_sanitizes_provider_failure(self):
        job=self.job()
        with patch.object(server,'summarize',return_value={'summary':'local fixture','summarySource':'full-transcript'}):server.process_summary(job['id'])
        saved=json.loads((server.DATA/f"{job['id']}.job.json").read_text())
        self.assertEqual(saved['summaryState'],'done');self.assertEqual(saved['summary'],'local fixture')
        with patch.object(server,'summarize',side_effect=RuntimeError('provider key SECRET error')):server.process_summary(job['id'])
        self.assertNotIn('SECRET',server.JOBS[job['id']]['summaryError'])
        self.assertEqual(server.JOBS[job['id']]['summaryState'],'error')

    def test_summary_redirect_cannot_forward_full_text_or_key_elsewhere(self):
        with self.assertRaisesRegex(ValueError,'重定向'):
            server.NoSummaryRedirect().redirect_request(None,None,307,'',{},'https://other.example')

    def test_summary_config_requires_model_and_rejects_embedded_credentials(self):
        for config in [{'SUMMARY_API_URL':'https://example.test/v1'}, {'SUMMARY_API_URL':'https://secret@example.test/v1','SUMMARY_MODEL':'m'}, {'SUMMARY_API_URL':'http://remote.test/v1','SUMMARY_MODEL':'m'}]:
            with patch.dict(server.os.environ,config,clear=True),self.assertRaises(ValueError):server.summary_config()

    def test_corrupt_saved_jobs_do_not_break_startup(self):
        for name,value in [('broken','not json'),('array','[]'),('invalid',json.dumps({'id':'7682056195934358827','state':'done','transcript':None}))]:
            (server.DATA/f'{name}.job.json').write_text(value)
        server.initialize()
        self.assertEqual(server.JOBS,{})


if __name__ == '__main__':
    unittest.main()
