"""Manage the macOS LaunchAgent for the local VideoTranscript v0.8.0 service."""
from __future__ import annotations

import argparse
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent
LABEL = 'com.webvideoreader.server'
PLIST = Path.home() / 'Library/LaunchAgents' / f'{LABEL}.plist'
DEFAULT_DATA = Path.home() / 'Library/Application Support/VideoTranscript/data'
DEFAULT_LOG = Path.home() / 'Library/Application Support/VideoTranscript/logs/server.log'
DEFAULT_PORT = 8765
DEFAULT_IDLE_TTL = 300


def discover_local_extension_ids(root: Path) -> list[str]:
    ext_target = (root / 'extension').resolve()
    chrome_dir = Path(os.environ.get('READER_CHROME_HOME', str(Path.home() / 'Library/Application Support/Google/Chrome')))
    found: set[str] = set()
    if not chrome_dir.is_dir():
        return []
    for profile in chrome_dir.glob('*'):
        if profile.name != 'Default' and not re.fullmatch(r'Profile \d+', profile.name):
            continue
        for fn in ('Preferences', 'Secure Preferences'):
            prefs_path = profile / fn
            if not prefs_path.is_file():
                continue
            try:
                prefs = json.loads(prefs_path.read_text())
            except (OSError, ValueError):
                continue
            settings = (prefs.get('extensions') or {}).get('settings')
            if not isinstance(settings, dict):
                continue
            for eid, entry in settings.items():
                if not re.fullmatch(r'[a-p]{32}', eid) or not isinstance(entry, dict):
                    continue
                raw_path = entry.get('path')
                if isinstance(raw_path, str) and raw_path:
                    try:
                        if Path(raw_path).resolve() == ext_target:
                            found.add(eid)
                    except OSError:
                        continue
    return sorted(found)


def build_plist(
    root: Path,
    python_bin: Path,
    data_dir: Path,
    log_path: Path,
    port: int = DEFAULT_PORT,
    idle_ttl: int = DEFAULT_IDLE_TTL,
    extension_ids: list[str] | None = None,
) -> dict:
    ids = extension_ids if extension_ids is not None else discover_local_extension_ids(root)
    env = {
        'HOME': str(Path.home()),
        'PATH': '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        'PYTHONDONTWRITEBYTECODE': '1',
        'READER_DATA_DIR': str(data_dir),
        'READER_ASR_IDLE_TTL': str(idle_ttl),
        'READER_LOCAL_AUTO_PAIR': '1',
    }
    if ids:
        env['READER_ALLOWED_EXTENSION_IDS'] = ','.join(ids)
    return {
        'Label': LABEL,
        'ProgramArguments': [str(python_bin), '-B', str(root / 'server.py'), '--port', str(port)],
        'WorkingDirectory': str(root),
        'EnvironmentVariables': env,
        'RunAtLoad': True,
        'KeepAlive': True,
        'StandardOutPath': str(log_path),
        'StandardErrorPath': str(log_path),
    }


def _gui_domain() -> str:
    return f'gui/{os.getuid()}'


def _read_token(data_dir: Path) -> str:
    try:
        return (data_dir / 'token.txt').read_text().strip()
    except OSError:
        return ''


def _probe_health(data_dir: Path, port: int = DEFAULT_PORT) -> dict | None:
    token = _read_token(data_dir)
    if not token:
        return None
    req = urllib.request.Request(
        f'http://127.0.0.1:{port}/api/health',
        headers={'X-Douyin-Reader-Token': token},
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=2) as resp:
            data = json.loads(resp.read(1024 * 1024))
            return data if data.get('service') == 'video-transcript' else None
    except (OSError, ValueError, urllib.error.URLError, http.client.HTTPException):
        return None


def _listening(port: int = DEFAULT_PORT) -> bool:
    with socket.socket() as s:
        s.settimeout(0.2)
        return s.connect_ex(('127.0.0.1', port)) == 0


def _rss_mb(pid: int | None) -> float | None:
    if not pid:
        return None
    try:
        res = subprocess.run(['/bin/ps', '-o', 'rss=', '-p', str(pid)], capture_output=True, text=True, timeout=3)
        if res.returncode == 0 and res.stdout.strip().isdigit():
            return round(int(res.stdout.strip()) / 1024.0, 1)
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _launchctl(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(['/bin/launchctl', *args], capture_output=True, text=True, timeout=15)


def status(data_dir: Path = DEFAULT_DATA, port: int = DEFAULT_PORT) -> dict:
    health = _probe_health(data_dir, port)
    pid = health.get('pid') if health else None
    return {
        'ok': True,
        'label': LABEL,
        'plistInstalled': PLIST.is_file(),
        'plistPath': str(PLIST),
        'dataPath': str(data_dir),
        'running': bool(health),
        'portListening': _listening(port),
        'version': health.get('version') if health else None,
        'pid': pid,
        'rssMb': _rss_mb(pid),
        'busy': bool(health and health.get('busy')),
        'activeTasks': health.get('activeTasks', 0) if health else 0,
        'asrBackend': health.get('asrBackend') if health else None,
        'asrModel': health.get('asrModel') if health else None,
        'transcriptionAvailable': health.get('transcriptionAvailable') if health else False,
        'ytDlpAvailable': health.get('ytDlpAvailable') if health else False,
        'summaryConfigured': health.get('summaryConfigured') if health else False,
    }


def _wait_ready(data_dir: Path, port: int, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        health = _probe_health(data_dir, port)
        if health and health.get('ok') and health.get('version') == '0.8.0':
            return health
        time.sleep(0.2)
    raise RuntimeError('服务未能在预期时间内就绪，请检查日志：' + str(DEFAULT_LOG))


def install(
    data_dir: Path = DEFAULT_DATA,
    log_path: Path = DEFAULT_LOG,
    port: int = DEFAULT_PORT,
    idle_ttl: int = DEFAULT_IDLE_TTL,
) -> dict:
    python_bin = ROOT / '.venv/bin/python'
    if not python_bin.is_file():
        raise RuntimeError(f'缺少虚拟环境解释器：{python_bin}，请先使用 uv 创建 .venv。')
    data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    data_dir.chmod(0o700)
    log_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    log_path.parent.chmod(0o700)
    PLIST.parent.mkdir(parents=True, exist_ok=True)

    if _listening(port) and not PLIST.is_file():
        current = _probe_health(data_dir, port)
        if not current or current.get('version') != '0.8.0':
            raise RuntimeError(f'端口 {port} 已被旧版或其他进程占用，请先停止该进程再安装自启服务。')

    plist_bytes = plistlib.dumps(build_plist(ROOT, python_bin, data_dir, log_path, port=port, idle_ttl=idle_ttl))
    tmp = PLIST.with_suffix('.plist.tmp')
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'wb') as f:
            os.fchmod(f.fileno(), 0o600)
            f.write(plist_bytes)
        tmp.replace(PLIST)
    finally:
        tmp.unlink(missing_ok=True)

    domain = _gui_domain()
    _launchctl('bootout', domain, str(PLIST))
    boot = _launchctl('bootstrap', domain, str(PLIST))
    if boot.returncode != 0:
        raise RuntimeError(f'launchctl bootstrap 失败：{boot.stderr.strip() or boot.stdout.strip()}')
    _launchctl('kickstart', '-k', f'{domain}/{LABEL}')
    _wait_ready(data_dir, port)
    return status(data_dir, port)


def restart(data_dir: Path = DEFAULT_DATA, port: int = DEFAULT_PORT, force: bool = False) -> dict:
    health = _probe_health(data_dir, port)
    if health and health.get('busy') and not force:
        raise RuntimeError('当前仍有转写或总结任务在进行中；如需强制重启请加 --force。')
    domain = _gui_domain()
    old_pid = health.get('pid') if health else None
    res = _launchctl('kickstart', '-k', f'{domain}/{LABEL}')
    if res.returncode != 0:
        raise RuntimeError(f'launchctl kickstart 失败：{res.stderr.strip() or res.stdout.strip()}')
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        h = _probe_health(data_dir, port)
        if h and h.get('ok') and (old_pid is None or h.get('pid') != old_pid):
            return status(data_dir, port)
        time.sleep(0.2)
    return status(data_dir, port)


def uninstall(data_dir: Path = DEFAULT_DATA, port: int = DEFAULT_PORT, force: bool = False) -> dict:
    health = _probe_health(data_dir, port)
    if health and health.get('busy') and not force:
        raise RuntimeError('当前仍有任务在进行中；请等待完成后停用，或加 --force。')
    _launchctl('bootout', _gui_domain(), str(PLIST))
    PLIST.unlink(missing_ok=True)
    return {**status(data_dir, port), 'message': '已卸载开机自启并停止服务，历史稿件与配置已保留。'}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description='管理视频文字稿 v0.8.0 macOS 开机自启服务')
    parser.add_argument('command', choices=['install', 'uninstall', 'status', 'restart'])
    parser.add_argument('--data-dir', type=Path, default=DEFAULT_DATA)
    parser.add_argument('--log-path', type=Path, default=DEFAULT_LOG)
    parser.add_argument('--port', type=int, default=DEFAULT_PORT)
    parser.add_argument('--idle-ttl', type=int, default=DEFAULT_IDLE_TTL)
    parser.add_argument('--force', action='store_true')
    args = parser.parse_args(argv)
    try:
        if args.command == 'install':
            res = install(args.data_dir, args.log_path, args.port, args.idle_ttl)
        elif args.command == 'uninstall':
            res = uninstall(args.data_dir, args.port, force=args.force)
        elif args.command == 'restart':
            res = restart(args.data_dir, args.port, force=args.force)
        else:
            res = status(args.data_dir, args.port)
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False))
        return 1
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
