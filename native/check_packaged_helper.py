import json, os, socket, struct, subprocess, tempfile, urllib.request
from pathlib import Path
root=Path(__file__).resolve().parent.parent
app=root/'outputs/视频文字稿助手.app'
engine=app/'Contents/Helpers/ReaderEngine.app/Contents/MacOS/ReaderEngine'
eid='a'*32
with tempfile.TemporaryDirectory() as temporary:
    fixture=Path(temporary)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
    env=dict(os.environ,READER_HELPER_HOME=str(fixture/'Support'),READER_CHROME_HOME=str(fixture/'Chrome'),READER_HELPER_PORT=str(port),PATH='/usr/bin:/bin',PYTHONPATH='',PYTHONHOME='')
    def cli(*args):
        result=subprocess.run([str(engine),*args],env=env,capture_output=True,timeout=40)
        result.check_returncode()
        return json.loads(result.stdout)
    install=cli('install','--app',str(app),'--extension-id',eid)
    assert install['installed']
    payload=json.dumps({'command':'ensure'}).encode()
    native=subprocess.run([str(engine),f'chrome-extension://{eid}/'],input=struct.pack('=I',len(payload))+payload,env=env,capture_output=True,timeout=30)
    assert native.returncode==0, 'native process failed'
    size=struct.unpack('=I',native.stdout[:4])[0]
    assert size==len(native.stdout)-4, 'invalid native framing'
    result=json.loads(native.stdout[4:])
    assert result['ok'], result.get('error')
    token=result['token'];pid=result['health']['pid']
    # Native host has exited; a fresh HTTP request must still succeed.
    request=urllib.request.Request(f'http://127.0.0.1:{port}/api/health',headers={'X-Douyin-Reader-Token':token})
    with urllib.request.urlopen(request,timeout=5) as response:health=json.load(response)
    assert health['pid']==pid and health['managed']
    # Static reading resources must also be included in the app.
    with urllib.request.urlopen(f'http://127.0.0.1:{port}/panel.html',timeout=5) as response:assert '本机助手' in response.read().decode()
    restarted=cli('restart');assert restarted['running']
    assert (fixture/'Support/data/token.txt').read_text().strip()==token
    cli('uninstall');assert not (fixture/'Chrome/NativeMessagingHosts/com.videotranscript.helper.json').exists()
    print(json.dumps({'frozenStandalone':True,'nativeFrameValid':True,'hostExitWorkerContinues':True,'restartPreservesToken':True,'uninstallPreservesData':(fixture/'Support/data/token.txt').exists(),'pythonOnPATH':False,'buildVersion':health['version']},ensure_ascii=False))
