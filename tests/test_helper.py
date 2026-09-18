import concurrent.futures
import io
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
from unittest.mock import patch
from http.server import ThreadingHTTPServer
import helper
import server

EID = 'a' * 32
ORIGIN = f'chrome-extension://{EID}/'


class HelperTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name); self.support = root/'Support'; self.data = self.support/'data'
        chrome = root/'Chrome'; self.manifest = chrome/'NativeMessagingHosts'/f'{helper.HOST_NAME}.json'
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); self.port = sock.getsockname()[1]
        for name, value in {'SUPPORT':self.support,'DATA':self.data,'CONFIG':self.support/'helper.json',
                            'CHROME':chrome,'MANIFEST':self.manifest,'LOG':self.support/'logs/service.log',
                            'PORT':self.port,'BASE':f'http://127.0.0.1:{self.port}'}.items():
            p=patch.object(helper,name,value);p.start();self.addCleanup(p.stop)
        env=patch.dict(os.environ,{'READER_HELPER_HOME':str(self.support),'READER_CHROME_HOME':str(chrome),'READER_HELPER_PORT':str(self.port)})
        env.start();self.addCleanup(env.stop)
        self.app=root/'视频文字稿助手.app'
        host=self.app/'Contents/Helpers/ReaderEngine.app/Contents/MacOS/ReaderEngine'
        host.parent.mkdir(parents=True);host.write_text('# fixture');host.chmod(0o700)

    def install(self):
        return helper.install(self.app,[EID])

    def frame(self, payload, origin=ORIGIN):
        data=json.dumps(payload).encode();output=io.BytesIO()
        helper.native_main(origin,io.BytesIO(struct.pack('=I',len(data))+data),output)
        raw=output.getvalue();size=struct.unpack('=I',raw[:4])[0]
        self.assertEqual(size,len(raw)-4)
        return json.loads(raw[4:])

    def test_install_registers_exact_origin_and_keeps_private_config(self):
        result=self.install()
        self.assertTrue(result['installed'])
        self.assertEqual(json.loads(self.manifest.read_text())['allowed_origins'],[ORIGIN])
        self.assertEqual(self.manifest.stat().st_mode & 0o777,0o600)
        self.assertEqual(self.support.stat().st_mode & 0o777,0o700)
        self.assertNotIn('token',result)

    def test_discovery_reads_only_matching_installed_extension_metadata(self):
        profile=helper.CHROME/'Default';profile.mkdir(parents=True)
        path=Path(helper.__file__).parent/'extension'
        good={'path':str(path),'manifest':{'name':'视频文字稿','side_panel':{'default_path':'panel.html'},'background':{'service_worker':'background.js'}}}
        (profile/'Secure Preferences').write_text(json.dumps({'extensions':{'settings':{EID:good,'b'*32:{'manifest':{'name':'Other'}}}}}))
        self.assertEqual(helper.discover_extensions(),{EID:str(path)})
        with patch.object(helper,'migration_candidate',return_value=None):
            self.assertTrue(helper.install(self.app)['installed'])

    def test_extension_with_copied_name_but_modified_code_is_not_auto_paired(self):
        import shutil
        path=Path(self.temp.name)/'fake-extension'
        shutil.copytree(Path(helper.__file__).parent/'extension',path)
        self.assertTrue(helper.trusted_extension(path))
        (path/'reader.js').write_text('/* unrelated code */')
        self.assertFalse(helper.trusted_extension(path))

    def test_invalid_id_does_not_register_a_wildcard(self):
        with self.assertRaises(helper.HelperError):helper.install(self.app,['*'])
        self.assertFalse(self.manifest.exists())

    def test_migration_copies_and_hashes_data_without_overwriting_original_or_existing_library(self):
        old=Path(self.temp.name)/'old';old.mkdir()
        (old/'token.txt').write_text('private-connection-code');(old/'summary-config.json').write_text('{"apiKey":"fixture-secret"}')
        helper.install(self.app,[EID],old)
        self.assertEqual((self.data/'summary-config.json').read_bytes(),(old/'summary-config.json').read_bytes())
        self.assertEqual((self.data/'token.txt').stat().st_mode & 0o777,0o600)
        self.assertEqual(len(json.loads((self.support/'migration.json').read_text())['files']),2)
        (old/'summary-config.json').write_text('changed old settings')
        helper.install(self.app,[EID],old)
        self.assertIn('fixture-secret',(self.data/'summary-config.json').read_text())

    def test_live_old_service_prevents_migration_and_symlinks_are_rejected(self):
        old=Path(self.temp.name)/'old';old.mkdir();(old/'token.txt').write_text('old-token')
        with patch.object(helper,'listening',return_value=True):
            with self.assertRaisesRegex(helper.HelperError,'旧服务'):helper.install(self.app,[EID],old)
        self.assertFalse(self.data.exists())
        (old/'secret-link').symlink_to(old/'token.txt')
        with self.assertRaisesRegex(helper.HelperError,'符号链接'):helper.install(self.app,[EID],old)
        self.assertFalse(self.data.exists())

    def test_untrusted_origin_and_arbitrary_commands_never_return_token_or_start_process(self):
        self.install()
        with patch.object(helper,'ensure_service') as start:
            self.assertEqual(self.frame({'command':'ensure'},'chrome-extension://'+'b'*32+'/')['code'],'forbidden')
            self.assertEqual(self.frame({'command':'exec','path':'/bin/sh'})['code'],'invalid_request')
            self.assertEqual(self.frame({'command':'exec'})['code'],'invalid_command')
            start.assert_not_called()

    def test_native_protocol_handles_fragmented_truncated_and_oversized_input(self):
        self.install()
        class Fragmented(io.BytesIO):
            def read(self,size=-1):return super().read(min(size,1))
        message=b'{"command":"status"}';out=io.BytesIO()
        helper.native_main(ORIGIN,Fragmented(struct.pack('=I',len(message))+message),out)
        self.assertTrue(json.loads(out.getvalue()[4:])['ok'])
        for raw,code in [(struct.pack('=I',99999),'invalid_size'),(struct.pack('=I',40)+b'{}','truncated_message')]:
            out=io.BytesIO();helper.native_main(ORIGIN,io.BytesIO(raw),out)
            self.assertEqual(json.loads(out.getvalue()[4:])['code'],code)

    def test_native_pairing_returns_token_only_for_ensure_not_status(self):
        self.install();self.data.mkdir();(self.data/'token.txt').write_text('fixture-native-token')
        with patch.object(helper,'ensure_service',return_value={'ok':True}):
            self.assertEqual(self.frame({'command':'ensure'})['token'],'fixture-native-token')
            self.assertNotIn('token',self.frame({'command':'status'}))

    def test_concurrent_cold_start_reuses_one_detached_service_restart_preserves_data(self):
        self.install();self.addCleanup(helper.stop_service)
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            results=list(pool.map(lambda _:helper.ensure_service(),range(3)))
        self.assertEqual(len({r['pid'] for r in results}),1)
        self.assertTrue(results[0]['managed']);self.assertTrue(results[0]['ok'])
        token=(self.data/'token.txt').read_text()
        pid=results[0]['pid'];second=helper.restart_service()
        self.assertNotEqual(pid,second['pid']);self.assertEqual(token,(self.data/'token.txt').read_text())
        self.assertEqual(helper.http('/api/jobs',token),{'jobs':[]})
        helper.uninstall();self.assertFalse(self.manifest.exists());self.assertTrue((self.data/'token.txt').exists())

    def test_foreign_listener_is_not_killed_or_replaced(self):
        self.install()
        with socket.socket() as listener:
            listener.bind(('127.0.0.1',self.port));listener.listen()
            with self.assertRaisesRegex(helper.HelperError,'占用'):helper.ensure_service()
            with self.assertRaisesRegex(helper.HelperError,'不会终止'):helper.stop_service()
            self.assertTrue(helper.listening())


class ManagedServerTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        for name,value in {'DATA':Path(self.temp.name),'JOBS':{},'TOKEN':'test-token','MANAGED':True,'STOPPING':threading.Event(),'ACTIVE_WORKERS':0}.items():
            p=patch.object(server,name,value);p.start();self.addCleanup(p.stop)
        self.host=ThreadingHTTPServer(('127.0.0.1',0),server.Handler)
        threading.Thread(target=self.host.serve_forever,daemon=True).start()
        self.addCleanup(self.host.server_close);self.addCleanup(self.host.shutdown)
        p=patch.object(helper,'BASE',f'http://127.0.0.1:{self.host.server_port}');p.start();self.addCleanup(p.stop)

    def test_busy_jobs_and_asr_to_summary_transition_reject_stop(self):
        for state in ['running','queued','summary']:
            server.JOBS={'x':{'state':'done' if state=='summary' else state,'summaryState':'running' if state=='summary' else ''}}
            with self.assertRaises(urllib.error.HTTPError) as exc:helper.http('/api/service/stop','test-token',{})
            self.assertEqual(exc.exception.code,409);self.assertFalse(server.STOPPING.is_set())
        server.JOBS={};server.ACTIVE_WORKERS=1
        with self.assertRaises(urllib.error.HTTPError):helper.http('/api/service/stop','test-token',{})
        self.assertTrue(helper.http('/api/health','test-token')['busy'])

    def test_stop_requires_auth_and_prevents_new_submissions(self):
        with self.assertRaises(urllib.error.HTTPError) as exc:helper.http('/api/service/stop','wrong-token',{})
        self.assertEqual(exc.exception.code,401);self.assertFalse(server.STOPPING.is_set())
        self.assertTrue(helper.http('/api/service/stop','test-token',{})['ok'])
        self.assertTrue(server.STOPPING.is_set())
        with self.assertRaisesRegex(ValueError,'重启'):
            server.submit({'id':'7683138238844520570','duration':30,'audioSources':[{'url':'https://v.douyinvod.com/fixture'}]})
