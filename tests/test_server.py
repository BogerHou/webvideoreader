import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class ServerTests(unittest.TestCase):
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


if __name__ == '__main__':
    unittest.main()
