import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import server

ID='7683138238844520570'
class AutoSummaryTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        for p in [patch.object(server,'DATA',Path(temp.name)),patch.object(server,'JOBS',{}),patch.dict(server.os.environ,{},clear=True)]:
            p.start(); self.addCleanup(p.stop)
        self.config={'enabled':True,'provider':'custom','apiUrl':'http://127.0.0.1:9999/v1','model':'fixture','apiKey':''}
        self.job={'id':ID,'state':'done','transcript':'[00:00] 开头的论点。\n'+'具体论证与例子。'*50+'\n最后的重要限制。'}
        server.JOBS[ID]=self.job

    def test_transcription_completion_queues_and_finishes_detailed_summary_without_panel(self):
        received=[]
        class Provider(BaseHTTPRequestHandler):
            def log_message(self,*args): pass
            def do_POST(self):
                received.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                self.send_response(200);self.end_headers()
                self.wfile.write(json.dumps({'choices':[{'message':{'content':'## 内容概览\n覆盖完整视频。\n## 详细要点\n- 论点与例子。\n## 关键细节与限制\n保留最后的重要限制。'}}]}).encode())
        host=ThreadingHTTPServer(('127.0.0.1',0),Provider)
        threading.Thread(target=host.serve_forever,daemon=True).start()
        self.addCleanup(host.server_close);self.addCleanup(host.shutdown)
        server.save_summary_config({**self.config,'apiUrl':f'http://127.0.0.1:{host.server_port}/v1'})
        video=server.validate_video({'id':ID,'duration':90,'audioSources':[{'url':'https://v26-web.douyinvod.com/fixture'}]})
        transcript=self.job['transcript'];self.job['state']='queued'
        def cli(*args,**kwargs):
            if args[0]=='transcribe': return {'projectId':'fixture-project'}
            if args[0]=='export': Path(args[-1]).write_text(transcript)
            return {}
        audit=json.dumps({'status':'ok',**{k:{'status':'PASS'} for k in ['sourceFidelity','timing','pins']}})
        with patch.object(server,'download_audio'),patch.object(server,'cli',side_effect=cli),patch.object(server.subprocess,'run') as run,patch.object(server,'SUMMARY_POOL') as pool:
            run.return_value.stdout=audit;run.return_value.returncode=0
            server.process(video)
            self.assertEqual(self.job['state'],'done');self.assertEqual(self.job['summaryState'],'queued')
            self.assertTrue(self.job['summaryAutomatic']);self.assertIsNotNone(self.job['summaryQueuedAt'])
            fn,id,config=pool.submit.call_args.args
        fn(id,config)
        self.assertEqual(self.job['summaryState'],'done');self.assertEqual(self.job['summaryStyle'],'detailed-v1')
        self.assertGreaterEqual(self.job['summaryElapsedSeconds'],0);self.assertIsNotNone(self.job['summaryStartedAt'])
        self.assertEqual(received[0]['messages'][1]['content'].split('\n\n',1)[1],transcript)
        self.assertIn('论证',received[0]['messages'][0]['content']);self.assertIn('1000–2000',received[0]['messages'][0]['content'])
        self.assertEqual(json.loads((server.DATA/f'{ID}.job.json').read_text())['summary'],self.job['summary'])

    def test_disabled_or_missing_configuration_does_not_queue_or_modify_transcript(self):
        with patch.object(server,'SUMMARY_POOL') as pool:
            server.ensure_summary(ID)
            server.save_summary_config({**self.config,'enabled':False,'apiKey':'fixture-key'})
            server.ensure_summary(ID);pool.submit.assert_not_called()
        self.assertEqual(self.job['state'],'done');self.assertNotIn('summaryState',self.job)

    def test_concurrent_auto_requests_are_deduplicated_and_failed_tasks_require_manual_retry(self):
        server.save_summary_config(self.config)
        with patch.object(server,'SUMMARY_POOL') as pool:
            threads=[threading.Thread(target=server.ensure_summary,args=(ID,)) for _ in range(8)]
            for t in threads:t.start()
            for t in threads:t.join()
            pool.submit.assert_called_once()
            server.update_job(ID,summaryState='error',summaryError='fixture provider failed')
            server.ensure_summary(ID);server.submit_summary(ID,automatic=True)
            self.assertEqual(pool.submit.call_count,1)
            server.submit_summary(ID)
            self.assertEqual(pool.submit.call_count,2)

    def test_automatic_summary_rejects_oversized_transcript_without_damaging_it(self):
        server.save_summary_config(self.config);self.job['transcript']='x'*45001
        with patch.object(server,'SUMMARY_POOL') as pool:
            server.ensure_summary(ID);pool.submit.assert_not_called()
        self.assertEqual(self.job['state'],'done');self.assertEqual(self.job['summaryState'],'error')
        self.assertEqual(len(self.job['transcript']),45001);self.assertIn('未截断',self.job['summaryError'])

    def test_provider_or_queue_failure_keeps_the_completed_transcript(self):
        server.save_summary_config(self.config)
        with patch.object(server,'SUMMARY_POOL') as pool:
            pool.submit.side_effect=RuntimeError('pool stopped');server.ensure_summary(ID)
        self.assertEqual(self.job['state'],'done');self.assertEqual(self.job['summaryState'],'error')
        with patch.object(server,'summarize',side_effect=ValueError('API Key 无效或已过期。')):
            server.process_summary(ID)
        self.assertEqual(self.job['state'],'done');self.assertEqual(self.job['summaryError'],'API Key 无效或已过期。')
        self.assertIn('最后的重要限制',self.job['transcript'])

    def test_saving_settings_does_not_bulk_summarize_history(self):
        with patch.object(server,'SUMMARY_POOL') as pool:
            server.save_summary_config(self.config);pool.submit.assert_not_called()
        self.assertNotIn('summaryState',self.job)
