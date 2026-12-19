"""Local companion: installation, process ownership and Chrome native messaging.

No shell commands or arbitrary paths are accepted over native messaging. The
HTTP token is returned only over Chrome's authenticated native channel.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import http.client as http_client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

VERSION = '0.8.0'
HOST_NAME = 'com.videotranscript.helper'
APP_NAME = '视频文字稿助手.app'
SUPPORT = Path(os.environ.get('READER_HELPER_HOME', str(Path.home() / 'Library/Application Support/VideoTranscript'))).resolve()
DATA = SUPPORT / 'data'
CONFIG = SUPPORT / 'helper.json'
CHROME = Path(os.environ.get('READER_CHROME_HOME', str(Path.home() / 'Library/Application Support/Google/Chrome')))
MANIFEST = CHROME / 'NativeMessagingHosts' / f'{HOST_NAME}.json'
LOG = SUPPORT / 'logs/service.log'
PORT = int(os.environ.get('READER_HELPER_PORT', '8765'))
BASE = f'http://127.0.0.1:{PORT}'
ID_PATTERN = re.compile(r'[a-p]{32}')
EXTENSION_FILES = ('manifest.json', 'background.js', 'connection.js', 'extract.js', 'bilibili.js',
                   'youtube.js', 'x.js', 'platforms.js', 'reader.js', 'panel.html', 'panel.js', 'panel.css',
                   'reader-view.html', 'reader-view.js', 'reader-view.css',
                   'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png')


class HelperError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        with open(temp, 'x', opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
            json.dump(value, f, ensure_ascii=False, indent=2)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


@contextmanager
def operation_lock():
    SUPPORT.mkdir(parents=True, exist_ok=True, mode=0o700)
    SUPPORT.chmod(0o700)
    with (SUPPORT / 'helper.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def engine_command():
    if getattr(sys, 'frozen', False):
        return [sys.executable]
    return [sys.executable, '-B', str(Path(__file__).with_name('helper_engine.py'))]


def discover_extensions():
    """Read only extension installation metadata; never read cookies or keys."""
    found = {}
    for profile in CHROME.glob('*'):
        if profile.name != 'Default' and not re.fullmatch(r'Profile \d+', profile.name):
            continue
        for filename in ('Preferences', 'Secure Preferences'):
            prefs = read_json(profile / filename, {})
            if not isinstance(prefs, dict):
                continue
            extensions = prefs.get('extensions')
            settings = extensions.get('settings') if isinstance(extensions, dict) else None
            if not isinstance(settings, dict):
                continue
            for eid, entry in settings.items():
                if not ID_PATTERN.fullmatch(eid) or not isinstance(entry, dict):
                    continue
                raw = entry.get('path', '')
                path = Path(raw) if isinstance(raw, str) and raw else None
                manifest = entry.get('manifest')
                if not isinstance(manifest, dict):
                    manifest = {}
                if path and path.is_absolute():
                    loaded = read_json(path / 'manifest.json', manifest)
                    if isinstance(loaded, dict):
                        manifest = loaded
                side_panel = manifest.get('side_panel')
                background = manifest.get('background')
                if (manifest.get('name') in ('影读', '视频文字稿', '抖音文字稿')
                        and isinstance(side_panel, dict) and side_panel.get('default_path') == 'panel.html'
                        and isinstance(background, dict) and background.get('service_worker') == 'background.js'
                        and path and path.is_absolute() and trusted_extension(path)):
                    found[eid] = str(path)
    return found


def trusted_extension(path):
    # Names alone are not identity: another installed extension can copy them.
    # Auto-pair only the exact shipped extension; custom builds require an ID
    # explicitly entered by the user in the helper window.
    shipped = Path(__file__).resolve().parent / 'extension'
    try:
        return all((path / name).is_file() and (path / name).read_bytes() == (shipped / name).read_bytes()
                   for name in EXTENSION_FILES)
    except OSError:
        return False


def migration_candidate(paths):
    candidates = set()
    for raw in paths:
        if not raw:
            continue
        for parent in [Path(raw), *list(Path(raw).parents)[:4]]:
            if (parent / 'server.py').is_file() and (parent / 'data/token.txt').is_file():
                candidates.add((parent / 'data').resolve())
                break
    if len(candidates) > 1:
        raise HelperError('migration_ambiguous', '找到多个旧资料库，请在助手中选择要迁入的项目目录。')
    return next(iter(candidates), None)


def token_at(data=None):
    data = DATA if data is None else data
    try:
        return (data / 'token.txt').read_text().strip()
    except OSError:
        return ''


def http(path, token, body=None):
    req = urllib.request.Request(BASE + path, data=None if body is None else json.dumps(body).encode(),
        headers={'X-Douyin-Reader-Token': token, 'Content-Type': 'application/json'})
    # Local communication must not inherit proxy settings or follow redirects.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(req, timeout=2) as response:
            return json.loads(response.read(1024 * 1024))
    except urllib.error.HTTPError as exc:
        exc.close()
        raise


def listening():
    with socket.socket() as s:
        s.settimeout(.2)
        return s.connect_ex(('127.0.0.1', PORT)) == 0


def probe():
    token = token_at()
    if not token:
        return None
    try:
        result = http('/api/health', token)
        if result.get('service') == 'video-transcript' and result.get('managed'):
            return result
    except (OSError, ValueError, http_client.HTTPException):
        pass
    return None


def sha256(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def migrate_data(source):
    """Copy before switching, verify every byte, preserve original media paths."""
    if DATA.exists() or source is None:
        return
    raw_source = Path(source)
    if raw_source.is_symlink():
        raise HelperError('migration_symlink', '旧资料库路径为符号链接，暂未迁移；原文件保持不变。')
    source = raw_source.resolve()
    if not (source / 'token.txt').is_file():
        raise HelperError('migration_invalid', '所选目录中没有旧资料库，请选择原项目目录。')
    if listening():
        raise HelperError('legacy_running', '旧服务仍在运行。请先关闭原来启动服务的终端，再点击“完成安装并连接”。')
    staging = SUPPORT / ('migration-' + uuid.uuid4().hex)
    try:
        files = [p for p in source.rglob('*')]
        if any(p.is_symlink() for p in files):
            raise HelperError('migration_symlink', '旧资料库含有符号链接，暂未迁移；原文件保持不变。')
        shutil.copytree(source, staging)
        verified = []
        for src in files:
            dst = staging / src.relative_to(source)
            dst.chmod(0o700 if dst.is_dir() else 0o600)
            if src.is_file():
                digest = sha256(src)
                if digest != sha256(dst):
                    raise HelperError('migration_changed', '迁移期间旧资料库发生变化，请停止旧服务后重试。')
                verified.append({'path': str(src.relative_to(source)), 'sha256': digest})
        staging.chmod(0o700)
        staging.replace(DATA)
        write_json(SUPPORT / 'migration.json', {'source': str(source), 'at': time.time(), 'files': verified})
    finally:
        if staging.exists():
            shutil.rmtree(staging)


def install(app_path, extension_ids=(), migrate_from=None):
    app = Path(app_path).resolve()
    host = app / 'Contents/Helpers/ReaderEngine.app/Contents/MacOS/ReaderEngine'
    if not host.is_file() or not os.access(host, os.X_OK):
        raise HelperError('app_invalid', '助手应用不完整，请重新安装。')
    discovered = discover_extensions()
    previous = read_json(CONFIG, {})
    ids = sorted(set(extension_ids or discovered or previous.get('extensionIds', [])))
    if not ids or any(not ID_PATTERN.fullmatch(eid) for eid in ids):
        raise HelperError('extension_missing', '未找到“视频文字稿”扩展。请先加载扩展，或在下方填写扩展 ID。')
    source = Path(migrate_from) if migrate_from else migration_candidate(discovered.values())
    if source and (source / 'data/token.txt').is_file():
        source = source / 'data'
    with operation_lock():
        migrate_data(source)
        write_json(CONFIG, {'version': VERSION, 'appPath': str(app), 'extensionIds': ids})
        write_json(MANIFEST, {'name': HOST_NAME, 'description': '视频文字稿本机助手',
            'path': str(host), 'type': 'stdio', 'allowed_origins': [f'chrome-extension://{eid}/' for eid in ids]})
    return {**status(), 'message': '安装完成。打开 Chrome 侧栏即可自动连接。'}


def check_installed():
    config, manifest = read_json(CONFIG, {}), read_json(MANIFEST, {})
    if manifest.get('name') != HOST_NAME or not config.get('extensionIds'):
        raise HelperError('not_installed', '请先打开“视频文字稿助手”，完成一次安装配置。')
    if not Path(manifest.get('path', '')).is_file():
        raise HelperError('app_moved', '助手的位置已改变，请重新打开助手完成连接配置。')
    return config


def ensure_service():
    with operation_lock():
        config = check_installed()
        current = probe()
        if current and current.get('stopping'):
            stop_deadline = time.monotonic() + 5
            while time.monotonic() < stop_deadline and listening():
                time.sleep(.1)
            current = probe()
        if current and not current.get('stopping'):
            return current
        if listening():
            raise HelperError('port_busy', '本机端口被旧服务或其他程序占用。请关闭旧版文字稿服务后重试。')
        LOG.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if LOG.exists() and LOG.stat().st_size > 2 * 1024 * 1024:
            LOG.replace(LOG.with_suffix('.previous.log'))
        allowed_env_keys = ('HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'HF_HOME', 'HF_HUB_CACHE', 'READER_BAOCUT', 'READER_ASR_MODEL', 'READER_ASR_BACKEND', 'READER_HELPER_PORT', 'READER_HELPER_HOME', 'READER_CHROME_HOME')
        env = {k: os.environ[k] for k in allowed_env_keys if k in os.environ}
        env.update({
            'READER_DATA_DIR': str(DATA),
            'READER_ALLOWED_EXTENSION_IDS': ','.join(config.get('extensionIds', [])),
            'PYTHONDONTWRITEBYTECODE': '1',
            'PATH': '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        })
        fd = os.open(LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, 'ab') as log:
            os.fchmod(log.fileno(), 0o600)
            process = subprocess.Popen([*engine_command(), '--serve'], stdin=subprocess.DEVNULL,
                stdout=log, stderr=log, env=env, cwd=SUPPORT, start_new_session=True, close_fds=True)
        # Reap a worker if this host stays alive; the daemon thread does not tie
        # worker lifetime to the short-lived Chrome native host process.
        threading.Thread(target=process.wait, daemon=True).start()
        deadline = time.monotonic() + 18
        while time.monotonic() < deadline:
            current = probe()
            if current:
                return current
            if process.poll() is not None:
                break
            time.sleep(.15)
        # Only clean up the process we just created; never kill a port owner.
        if process.poll() is None:
            process.terminate()
        raise HelperError('start_failed', '本机服务未能启动。请打开助手，查看运行日志后重试。')


def stop_service():
    current = probe()
    if not current:
        if listening():
            raise HelperError('port_busy', '端口被其他服务占用，助手不会终止它。')
        return
    try:
        http('/api/service/stop', token_at(), {})
    except urllib.error.HTTPError as exc:
        if exc.code == 409:
            raise HelperError('busy', '仍有转写或总结任务进行中，请完成后再重启或停用助手。') from exc
        raise HelperError('stop_failed', '服务暂时无法停止，请稍后重试。') from exc
    except (OSError, ValueError, http_client.HTTPException):
        if not listening():
            return
        raise HelperError('stop_failed', '服务暂时无法停止，请稍后重试。')
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        if not listening():
            return
        time.sleep(.1)
    raise HelperError('stop_timeout', '服务仍在退出，请稍后重试。')


def restart_service():
    with operation_lock():
        stop_service()
    return ensure_service()


def uninstall():
    with operation_lock():
        stop_service()
        if read_json(MANIFEST, {}).get('name') == HOST_NAME:
            MANIFEST.unlink(missing_ok=True)
        CONFIG.unlink(missing_ok=True)
    return {**status(), 'installed': False, 'message': '已停用自动连接并停止服务。稿件和 API 配置已保留；可将助手应用移到废纸篓。'}


def status():
    config = read_json(CONFIG, {})
    manifest = read_json(MANIFEST, {})
    current = probe()
    installed = bool(config.get('extensionIds') and manifest.get('name') == HOST_NAME and Path(manifest.get('path', '')).is_file())
    return {'ok': True, 'version': VERSION, 'installed': installed, 'running': bool(current),
        'busy': bool(current and current.get('busy')), 'activeTasks': current.get('activeTasks', 0) if current else 0,
        'dataPath': str(DATA), 'logPath': str(LOG), 'extensionIds': config.get('extensionIds', []),
        'transcriptionAvailable': Path(os.environ.get('READER_BAOCUT', '/Applications/BaoCut.app/Contents/MacOS/baocut-cli')).is_file(),
        'ffmpegAvailable': any((Path(p) / 'ffmpeg').is_file() for p in ('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'))}


def native_reply(message):
    if not isinstance(message, dict) or set(message) != {'command'}:
        raise HelperError('invalid_request', '本机助手请求格式无效。')
    command = message['command']
    if command == 'status':
        return status()
    if command in ('ensure', 'restart'):
        current = ensure_service() if command == 'ensure' else restart_service()
        return {'ok': True, 'version': VERSION, 'token': token_at(), 'health': current}
    if command == 'open-app':
        config = check_installed()
        manifest = read_json(MANIFEST, {})
        app = Path(config.get('appPath', '')).resolve()
        host_path = Path(manifest.get('path', '')).resolve()
        if app.suffix != '.app' or not app.is_dir() or not host_path.is_relative_to(app):
            raise HelperError('app_invalid', '助手应用路径无效，请重新打开助手完成安装配置。')
        subprocess.run(['/usr/bin/open', '-a', str(app)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=True)
        return {'ok': True}
    raise HelperError('invalid_command', '不支持的本机助手操作。')


def read_exact(stream, size):
    parts = bytearray()
    while len(parts) < size:
        chunk = stream.read(size - len(parts))
        if not chunk:
            raise HelperError('truncated_message', '本机消息不完整。')
        parts.extend(chunk)
    return bytes(parts)


def native_main(origin, reader=None, writer=None):
    reader, writer = reader or sys.stdin.buffer, writer or sys.stdout.buffer
    try:
        config = check_installed()
        if origin not in [f'chrome-extension://{eid}/' for eid in config['extensionIds']]:
            raise HelperError('forbidden', '此扩展没有连接助手的权限。')
        size = struct.unpack('=I', read_exact(reader, 4))[0]
        if size < 2 or size > 4096:
            raise HelperError('invalid_size', '本机消息大小无效。')
        message = json.loads(read_exact(reader, size))
        result = native_reply(message)
    except HelperError as exc:
        result = {'ok': False, 'code': exc.code, 'error': str(exc)}
    except Exception:
        # Never send exception repr, request content, or filesystem secrets.
        result = {'ok': False, 'code': 'internal_error', 'error': '本机助手未能完成操作，请打开助手查看状态。'}
    payload = json.dumps(result, ensure_ascii=False).encode()
    writer.write(struct.pack('=I', len(payload)) + payload)
    writer.flush()


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if args and args[0].startswith('chrome-extension://'):
        native_main(args[0])
        return
    if args == ['--serve']:
        os.environ['READER_DATA_DIR'] = str(DATA)
        if getattr(sys, 'frozen', False):
            import certifi
            os.environ['SSL_CERT_FILE'] = certifi.where()
        import server
        server.main(['--managed', '--port', str(PORT)])
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['install', 'status', 'start', 'restart', 'uninstall', 'discover'])
    parser.add_argument('--app')
    parser.add_argument('--extension-id', action='append', default=[])
    parser.add_argument('--migrate-from')
    parsed = parser.parse_args(args)
    try:
        if parsed.command == 'install':
            result = install(parsed.app or '', parsed.extension_id, parsed.migrate_from)
        elif parsed.command == 'discover':
            result = {'ok': True, 'extensions': discover_extensions()}
        elif parsed.command in ('start', 'restart'):
            ensure_service() if parsed.command == 'start' else restart_service()
            result = status()
        elif parsed.command == 'uninstall':
            result = uninstall()
        else:
            result = status()
    except HelperError as exc:
        result = {'ok': False, 'code': exc.code, 'error': str(exc)}
    except Exception:
        result = {'ok': False, 'code': 'internal_error', 'error': '操作失败，请检查助手安装位置和本机文件权限。'}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get('ok') else 1
