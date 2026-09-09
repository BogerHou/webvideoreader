import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, MagicMock
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import server


def video(cid='102', part=2):
    return {'id':f'bili_BV1AwbV6nEaF_{cid}','platform':'bilibili','bvid':'BV1AwbV6nEaF','cid':cid,'part':part,'partTitle':'实践','title':'课程','duration':45,'audioSources':[{'url':'https://upos.bilivideo.com/audio'}]}


class BilibiliTests(unittest.TestCase):
    def test_identity_and_canonical_part_url(self):
        v=server.validate_video(video())
        self.assertEqual(v['url'],'https://www.bilibili.com/video/BV1AwbV6nEaF/?p=2')
        self.assertEqual(v['part'],2)
        for delta in [{'cid':'101'},{'part':0},{'part':True},{'bvid':'../../bad'},{'id':'../../bad'},{'platform':'douyin'},{'mediaError':'preview'}]:
            with self.subTest(delta=delta), self.assertRaises(ValueError):server.validate_video({**video(),**delta})

    def test_platform_cdn_allowlist_and_redirects(self):
        for host in ['upos.bilivideo.com','peer.bilivideo.cn']:
            self.assertEqual(server.check_media_url(f'https://{host}/a','bilibili'),f'https://{host}/a')
        for url in ['http://upos.bilivideo.com/a','https://evil-bilivideo.com/a','https://x.bilivideo.com.evil.test/a','https://x.bilivideo.com:8080/a','https://a:b@x.bilivideo.com/a','https://v.douyinvod.com/a','https://127.0.0.1/a']:
            with self.subTest(url=url), self.assertRaises(ValueError):server.check_media_url(url,'bilibili')
        with self.assertRaises(ValueError):server.check_media_url('https://upos.bilivideo.com/a')
        with self.assertRaises(ValueError):server.SafeRedirect('bilibili').redirect_request(None,None,302,'',{},'http://127.0.0.1/secret')

    def test_two_parts_persist_separately_and_legacy_douyin_restores(self):
        with tempfile.TemporaryDirectory() as path, patch.object(server,'DATA',Path(path)),patch.object(server,'JOBS',{}),patch.object(server,'POOL') as pool,patch.object(server,'TOKEN','fixture'):
            a=server.submit(video('101',1));b=server.submit(video());server.submit(video())
            self.assertEqual(pool.submit.call_count,2);self.assertNotEqual(a['id'],b['id'])
            for j in [a,b]:server.update_job(j['id'],state='done',transcript='这一 P 的全文',summaryState='done',summary='这一 P 的总结')
            old={'id':'7683138238844520570','state':'done','transcript':'已有抖音全文'};server.save_job(old)
            server.JOBS.clear();server.initialize()
            self.assertEqual(len(server.JOBS),3);self.assertEqual(server.JOBS[b['id']]['part'],2)
            self.assertEqual(server.JOBS[old['id']]['transcript'],old['transcript'])
            self.assertNotIn('audioSources',json.loads((Path(path)/(b['id']+'.job.json')).read_text()))

    def test_download_sends_bili_referer_without_cookies(self):
        response=MagicMock();response.headers={'Content-Length':'128'};response.read.side_effect=[b'a'*128,b'']
        with tempfile.TemporaryDirectory() as path,patch.object(server.urllib.request,'build_opener') as build:
            build.return_value.open.return_value.__enter__.return_value=response
            output=Path(path)/'audio.m4a';server.download_audio(server.validate_video(video()),output)
            req=build.return_value.open.call_args.args[0]
            self.assertEqual(req.get_header('Referer'),'https://www.bilibili.com/')
            self.assertIsNone(req.get_header('Cookie'));self.assertEqual(output.read_bytes(),b'a'*128)

    def test_long_titles_and_speaker_labels_do_not_count_as_speech(self):
        raw='# '+('很长的视频标题'*30)+'\n\n## Transcript\n\n[00:00] **Speaker 1:** 通知。\n'
        self.assertEqual(server.recognized_text(raw),'通知')
        self.assertEqual(server.recognized_text('[00:12:34] **Speaker 2:** 中文和 English 都保留。'),'中文和English都保留')
