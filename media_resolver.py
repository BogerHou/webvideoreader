"""Multi-platform media metadata, subtitle-first extraction, and yt-dlp helpers."""
from __future__ import annotations

import hashlib
import html
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlparse
import urllib.request

from asr_engine import format_timestamp

PLATFORMS = {
    'douyin': {
        'label': '抖音',
        'hosts': ('.douyinvod.com',),
        'referer': 'https://www.douyin.com/',
        'id_regex': re.compile(r'\d{15,22}'),
    },
    'bilibili': {
        'label': 'B 站',
        'hosts': ('.bilivideo.com', '.bilivideo.cn', '.akamaized.net'),
        'referer': 'https://www.bilibili.com/',
        'id_regex': re.compile(r'bili_BV[A-Za-z0-9]{10}_[1-9]\d{0,19}'),
    },
    'youtube': {
        'label': 'YouTube',
        'hosts': (),
        'referer': 'https://www.youtube.com/',
        'id_regex': re.compile(r'yt_[A-Za-z0-9_-]{11}'),
    },
    'x': {
        'label': 'X',
        'hosts': (),
        'referer': 'https://x.com/',
        'id_regex': re.compile(r'x_\d{10,22}'),
    },
    'xiaohongshu': {
        'label': '小红书',
        'hosts': (),
        'referer': 'https://www.xiaohongshu.com/',
        'id_regex': re.compile(r'xhs_[A-Za-z0-9]{16,32}'),
    },
    'web': {
        'label': '网页视频',
        'hosts': (),
        'referer': '',
        'id_regex': re.compile(r'web_[0-9a-f]{16}'),
    },
}

_VALID_ID_RE = re.compile(
    r'(?:\d{15,22}'
    r'|bili_BV[A-Za-z0-9]{10}_[1-9]\d{0,19}'
    r'|yt_[A-Za-z0-9_-]{11}'
    r'|x_\d{10,22}'
    r'|xhs_[A-Za-z0-9]{16,32}'
    r'|web_[0-9a-f]{16})'
)


def valid_video_id(value) -> bool:
    return isinstance(value, str) and bool(_VALID_ID_RE.fullmatch(value))


def ytdlp_available() -> bool:
    return bool(shutil.which('yt-dlp'))


def infer_platform_from_url(raw_url: str) -> tuple[str, str, str]:
    """Return (platform, video_id, canonical_url) for a supported HTTP/HTTPS video URL."""
    if not isinstance(raw_url, str) or len(raw_url) > 2048 or re.search(r'[\x00-\x20\x7f]', raw_url.strip()):
        raise ValueError('视频链接格式无效。')
    parsed = urlparse(raw_url.strip())
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('视频链接须为有效的 HTTP/HTTPS 地址。')
    host = parsed.hostname.lower()

    if host in ('www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be'):
        vid = None
        if host == 'youtu.be':
            seg = parsed.path.strip('/').split('/')[0]
            if re.fullmatch(r'[A-Za-z0-9_-]{11}', seg):
                vid = seg
        elif parsed.path == '/watch':
            v = parse_qs(parsed.query).get('v', [''])[0]
            if re.fullmatch(r'[A-Za-z0-9_-]{11}', v):
                vid = v
        else:
            m = re.match(r'^/(?:shorts|live|embed)/([A-Za-z0-9_-]{11})(?:/|$)', parsed.path)
            if m:
                vid = m.group(1)
        if not vid:
            raise ValueError('未识别到有效的 YouTube 视频编号。')
        return 'youtube', f'yt_{vid}', f'https://www.youtube.com/watch?v={vid}'

    if host in ('www.douyin.com', 'douyin.com'):
        m = re.match(r'^/video/(\d{15,22})(?:/|$)', parsed.path)
        modal = parse_qs(parsed.query).get('modal_id', [''])[0]
        vid = modal if re.fullmatch(r'\d{15,22}', modal) else (m.group(1) if m else '')
        if vid:
            return 'douyin', vid, f'https://www.douyin.com/video/{vid}'

    if host in ('x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.x.com', 'mobile.twitter.com'):
        i_match = re.match(r'^/i/(?:web/)?status/(\d{10,22})(?:/|$)', parsed.path)
        u_match = re.match(r'^/([^/]+)/status/(\d{10,22})(?:/|$)', parsed.path)
        if i_match:
            sid = i_match.group(1)
            return 'x', f'x_{sid}', f'https://x.com/i/status/{sid}'
        if u_match:
            user, sid = u_match.group(1), u_match.group(2)
            canonical = f'https://x.com/i/status/{sid}' if user == 'i' else f'https://x.com/{user}/status/{sid}'
            return 'x', f'x_{sid}', canonical

    if host in ('www.xiaohongshu.com', 'xiaohongshu.com'):
        m = re.match(r'^/(?:explore|discovery/item)/([A-Za-z0-9]{16,32})(?:/|$)', parsed.path)
        if m:
            vid = m.group(1)
            return 'xiaohongshu', f'xhs_{vid}', f'https://www.xiaohongshu.com/explore/{vid}'

    digest = hashlib.sha256(parsed.geturl().encode('utf-8')).hexdigest()[:16]
    return 'web', f'web_{digest}', parsed.geturl()


def clean_subtitle_text(text: str) -> str:
    text = re.sub(r'<\d{2}:\d{2}(?::\d{2})?\.\d{3}>', '', str(text or ''))
    text = re.sub(r'</?[^>]+>', '', text)
    text = html.unescape(text)
    return re.sub(r'\s+', ' ', text).strip()


def _parse_vtt_time(token: str) -> float:
    token = token.strip().replace(',', '.')
    parts = token.split(':')
    if len(parts) == 2:
        return int(parts[0]) * 60 + float(parts[1])
    if len(parts) == 3:
        return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
    raise ValueError(f'Invalid timestamp: {token}')


def deduplicate_rolling_segments(segments: list[dict]) -> list[dict]:
    """Collapse rolling/overlapping auto-caption lines while keeping clean cues."""
    cleaned: list[dict] = []
    for seg in segments:
        text = clean_subtitle_text(seg.get('text', ''))
        if not text:
            continue
        start = float(seg.get('start', 0.0))
        end = float(seg.get('end', start))
        if cleaned:
            prev = cleaned[-1]
            prev_text = prev['text']
            if text == prev_text:
                prev['end'] = max(prev['end'], end)
                continue
            # Rolling captions often emit "line A" then "line A line B".
            if text.startswith(prev_text) and len(text) > len(prev_text):
                tail = text[len(prev_text):].strip()
                if not tail:
                    prev['end'] = max(prev['end'], end)
                    continue
                if end - prev['start'] <= 8.0 and len(text) <= 120:
                    prev['text'] = text
                    prev['end'] = max(prev['end'], end)
                    continue
                text = tail
        cleaned.append({'start': start, 'end': end, 'text': text})
    return cleaned


def parse_vtt(vtt_text: str) -> list[dict]:
    segments: list[dict] = []
    blocks = re.split(r'\r?\n\r?\n+', str(vtt_text or '').lstrip('\ufeff'))
    time_re = re.compile(r'((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})')
    for block in blocks:
        lines = [line.strip() for line in block.splitlines() if line.strip()]
        if not lines:
            continue
        if lines[0].startswith(('WEBVTT', 'NOTE', 'STYLE', 'REGION', 'Kind:', 'Language:')):
            continue
        match = None
        text_start_idx = 0
        for idx, line in enumerate(lines):
            match = time_re.search(line)
            if match:
                text_start_idx = idx + 1
                break
        if not match:
            continue
        try:
            start = _parse_vtt_time(match.group(1))
            end = _parse_vtt_time(match.group(2))
        except ValueError:
            continue
        text = ' '.join(lines[text_start_idx:])
        cleaned = clean_subtitle_text(text)
        if cleaned:
            segments.append({'start': start, 'end': end, 'text': cleaned})
    return deduplicate_rolling_segments(segments)


def parse_json3(data: dict) -> list[dict]:
    if not isinstance(data, dict):
        return []
    segments: list[dict] = []
    for event in data.get('events') or []:
        if not isinstance(event, dict):
            continue
        segs = event.get('segs')
        if not isinstance(segs, list):
            continue
        text = ''.join(str(s.get('utf8', '')) for s in segs if isinstance(s, dict))
        cleaned = clean_subtitle_text(text)
        if not cleaned:
            continue
        start = float(event.get('tStartMs', 0)) / 1000.0
        dur = float(event.get('dDurationMs', 0)) / 1000.0
        segments.append({'start': start, 'end': start + max(0.0, dur), 'text': cleaned})
    return deduplicate_rolling_segments(segments)


def parse_bili_subtitle(data: dict) -> list[dict]:
    if not isinstance(data, dict):
        return []
    segments: list[dict] = []
    for item in data.get('body') or []:
        if not isinstance(item, dict):
            continue
        cleaned = clean_subtitle_text(item.get('content', ''))
        if not cleaned:
            continue
        start = float(item.get('from', 0.0))
        end = float(item.get('to', start))
        segments.append({'start': start, 'end': end, 'text': cleaned})
    return deduplicate_rolling_segments(segments)


def format_subtitle_segments(segments: list[dict], max_span_sec: float = 15.0, max_chars: int = 180) -> str:
    deduped = deduplicate_rolling_segments(segments)
    if not deduped:
        return ''
    paragraphs: list[str] = []
    buf_start: float | None = None
    buf_parts: list[str] = []
    buf_len = 0

    def flush():
        nonlocal buf_start, buf_parts, buf_len
        if buf_parts and buf_start is not None:
            joined = ' '.join(buf_parts).strip()
            if joined:
                paragraphs.append(f'{format_timestamp(buf_start)} {joined}')
        buf_start = None
        buf_parts = []
        buf_len = 0

    for seg in deduped:
        text = seg['text']
        start = float(seg.get('start', 0.0))
        if buf_start is None:
            buf_start = start
        elif (start - buf_start >= max_span_sec) or (buf_len + len(text) > max_chars):
            flush()
            buf_start = start
        buf_parts.append(text)
        buf_len += len(text) + 1
    flush()
    return '\n\n'.join(paragraphs)


def _ytdlp_proxy_args() -> list[str]:
    if any(os.environ.get(k) for k in ('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy')):
        return []
    try:
        proxies = urllib.request.getproxies()
    except Exception:
        return []
    proxy = proxies.get('https') or proxies.get('http') or ''
    if proxy and re.match(r'^(?:https?|socks5h?)://', proxy, re.IGNORECASE):
        return ['--proxy', proxy]
    return []


def _fmt_bytes(num: float | int) -> str:
    n = float(num or 0)
    if n <= 0:
        return ''
    if n >= 1024 * 1024 * 1024:
        return f'{n / (1024 * 1024 * 1024):.2f} GB'
    if n >= 1024 * 1024:
        return f'{n / (1024 * 1024):.1f} MB'
    return f'{max(1, round(n / 1024))} KB'


def _fmt_eta(sec: float | int | None) -> str:
    if sec is None or sec < 0:
        return ''
    s = int(sec)
    if s >= 3600:
        return f'{s // 3600}h{(s % 3600) // 60}m'
    if s >= 60:
        return f'{s // 60}m{s % 60:02d}s'
    return f'{s}s'


def _safe_float(raw: str) -> float | None:
    s = str(raw or '').strip().rstrip('%')
    if not s or s.upper() in ('NA', 'N/A', 'UNKNOWN', 'NONE'):
        return None
    try:
        val = float(s)
        return val if val == val else None
    except ValueError:
        return None


def _make_ytdlp_line_handler(on_progress, stage_prefix: str = '正在下载'):
    if not on_progress:
        return None
    last_emit = [0.0]
    last_stage = ['']

    def emit(payload: dict, force: bool = False):
        now = time.monotonic()
        stage_changed = payload.get('stage') != last_stage[0]
        if not force and not stage_changed and now - last_emit[0] < 0.3:
            return
        last_stage[0] = payload.get('stage') or ''
        last_emit[0] = now
        try:
            on_progress(payload)
        except Exception:
            pass

    def handle_line(line: str):
        if line.startswith('WVR_PROG|'):
            parts = line.split('|')
            if len(parts) < 9:
                return
            pct = _safe_float(parts[1])
            dl_bytes = _safe_float(parts[2]) or 0.0
            total_bytes = _safe_float(parts[3]) or _safe_float(parts[4]) or 0.0
            speed = _safe_float(parts[5]) or 0.0
            eta = _safe_float(parts[6])
            frag_idx = _safe_float(parts[7])
            frag_cnt = _safe_float(parts[8])

            if pct is None and total_bytes > 0 and dl_bytes > 0:
                pct = min(100.0, dl_bytes / total_bytes * 100.0)
            if pct is None and frag_idx and frag_cnt and frag_cnt > 0:
                pct = min(100.0, frag_idx / frag_cnt * 100.0)

            msg_parts = [stage_prefix]
            if pct is not None:
                msg_parts[0] = f'{stage_prefix} {pct:.0f}%'
            if total_bytes > 0:
                msg_parts.append(f'{_fmt_bytes(dl_bytes)} / {_fmt_bytes(total_bytes)}')
            elif dl_bytes > 0:
                msg_parts.append(_fmt_bytes(dl_bytes))
            elif frag_idx and frag_cnt:
                msg_parts.append(f'{int(frag_idx)}/{int(frag_cnt)} 片')
            if speed > 0:
                msg_parts.append(f'{_fmt_bytes(speed)}/s')
            if eta is not None and eta >= 0:
                msg_parts.append(f'剩余 {_fmt_eta(eta)}')

            emit({
                'stage': 'downloading',
                'percent': round(pct, 1) if pct is not None else None,
                'downloadedBytes': int(dl_bytes),
                'totalBytes': int(total_bytes),
                'speedBps': int(speed),
                'etaSeconds': int(eta) if eta is not None else None,
                'message': ' · '.join(msg_parts),
            }, force=pct is not None and pct >= 99.9)
            return

        if re.match(r'^\[(?:twitter|youtube|BiliBili|generic|extractor)\]', line, re.IGNORECASE):
            if last_stage[0] != 'resolving':
                emit({'stage': 'resolving', 'percent': None, 'message': '正在解析视频地址…'}, force=True)
        elif re.match(r'^\[(?:Merger|Fixup|ExtractAudio|VideoRemuxer)\]', line, re.IGNORECASE):
            if last_stage[0] != 'merging':
                emit({'stage': 'merging', 'percent': None, 'message': '正在封装 MP4…'}, force=True)

    return handle_line


def _run_cancellable(cmd: list[str], *, timeout: int, cancel_event=None, on_line=None) -> subprocess.CompletedProcess:
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    out_lines: list[str] = []
    err_lines: list[str] = []

    def _drain(stream, bucket):
        try:
            for raw in stream:
                bucket.append(raw)
                if on_line is not None:
                    try:
                        on_line(raw.rstrip('\r\n'))
                    except Exception:
                        pass
        except Exception:
            pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    t_out = threading.Thread(target=_drain, args=(proc.stdout, out_lines), daemon=True)
    t_err = threading.Thread(target=_drain, args=(proc.stderr, err_lines), daemon=True)
    t_out.start()
    t_err.start()

    deadline = time.monotonic() + timeout
    while proc.poll() is None:
        if cancel_event and cancel_event.is_set():
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            t_out.join(timeout=2)
            t_err.join(timeout=2)
            raise InterruptedError('已取消任务。')
        if time.monotonic() > deadline:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            t_out.join(timeout=2)
            t_err.join(timeout=2)
            raise TimeoutError('媒体拉取超时，请重试。')
        time.sleep(0.15)
    t_out.join(timeout=2)
    t_err.join(timeout=2)
    return subprocess.CompletedProcess(cmd, proc.returncode, ''.join(out_lines), ''.join(err_lines))


def probe_metadata(url: str, timeout: int = 25) -> dict:
    ytdlp = shutil.which('yt-dlp')
    if not ytdlp:
        raise ValueError('缺少 yt-dlp，无法解析该链接。')
    completed = subprocess.run(
        [ytdlp, *_ytdlp_proxy_args(), '--dump-single-json', '--no-download', '--no-playlist', '--', url],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if completed.returncode != 0:
        raise ValueError('yt-dlp 无法获取该视频信息，请确认链接可公开访问。')
    data = json.loads(completed.stdout)
    return {
        'title': str(data.get('title') or '视频')[:1000],
        'author': str(data.get('uploader') or data.get('channel') or '')[:100],
        'duration': float(data.get('duration') or 0),
        'webpage_url': str(data.get('webpage_url') or url),
        'extractor': str(data.get('extractor_key') or ''),
    }


def _sub_lang_score(path: Path) -> tuple[int, int]:
    name = path.name.lower()
    lang_order = ('.zh-hans.', '.zh-cn.', '.zh.', '.zh-hant.', '.en-orig.', '.en.')
    for idx, marker in enumerate(lang_order):
        if marker in name:
            return (0, idx)
    return (1, 99)


def fetch_subtitles_ytdlp(
    url: str,
    workdir: Path,
    timeout: int = 30,
    cancel_event=None,
    recognized_len_fn=None,
) -> str | None:
    ytdlp = shutil.which('yt-dlp')
    if not ytdlp:
        return None
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    out_tpl = str(workdir / 'sub')
    try:
        completed = _run_cancellable(
            [
                ytdlp,
                *_ytdlp_proxy_args(),
                '--skip-download',
                '--no-playlist',
                '--write-subs',
                '--write-auto-subs',
                '--sub-langs', 'zh-Hans,zh-CN,zh,zh-Hant,en-orig,en',
                '--sub-format', 'vtt/srt',
                '--convert-subs', 'vtt',
                '-o', out_tpl,
                '--', url,
            ],
            timeout=timeout,
            cancel_event=cancel_event,
        )
    except (OSError, TimeoutError):
        return None
    if completed.returncode != 0:
        return None
    vtts = sorted(workdir.glob('sub*.vtt'), key=_sub_lang_score)
    for vtt in vtts:
        segments = parse_vtt(vtt.read_text(errors='ignore'))
        formatted = format_subtitle_segments(segments)
        if not formatted:
            continue
        if recognized_len_fn is not None and recognized_len_fn(formatted) < 12:
            continue
        return formatted
    return None


def download_audio_ytdlp(
    url: str,
    output_path: Path,
    cancel_event=None,
    timeout: int = 300,
    on_progress=None,
) -> Path:
    ytdlp = shutil.which('yt-dlp')
    if not ytdlp:
        raise ValueError('缺少 yt-dlp，无法下载该平台音频。')
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_prefix = output_path.with_suffix('.ytdlp.tmp')
    for old in output_path.parent.glob(tmp_prefix.name + '*'):
        old.unlink(missing_ok=True)
    tpl = 'download:WVR_PROG|%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s'
    line_handler = _make_ytdlp_line_handler(on_progress, stage_prefix='正在下载音轨')
    try:
        completed = _run_cancellable(
            [
                ytdlp,
                *_ytdlp_proxy_args(),
                '--no-playlist',
                '--newline',
                '--progress',
                '--progress-template', tpl,
                '--concurrent-fragments', '8',
                '--max-filesize', '128m',
                '-f', 'bestaudio[ext=m4a][abr<=128]/bestaudio[abr<=128]/bestaudio[ext=m4a]/bestaudio/best',
                '-o', f'{tmp_prefix}.%(ext)s',
                '--', url,
            ],
            timeout=timeout,
            cancel_event=cancel_event,
            on_line=line_handler,
        )
        if completed.returncode != 0:
            raise ValueError('yt-dlp 下载音频失败，请确认原视频可正常播放。')
        candidates = [p for p in output_path.parent.glob(tmp_prefix.name + '.*') if p.is_file() and not p.name.endswith('.part')]
        if not candidates:
            raise ValueError('yt-dlp 未产生可用音频文件。')
        candidates[0].replace(output_path)
        return output_path
    finally:
        for leftover in output_path.parent.glob(tmp_prefix.name + '*'):
            leftover.unlink(missing_ok=True)


def download_video_ytdlp(
    url: str,
    output_path: Path,
    cancel_event=None,
    timeout: int = 900,
    max_filesize: str = '4G',
    on_progress=None,
) -> Path:
    ytdlp = shutil.which('yt-dlp')
    if not ytdlp:
        raise ValueError('缺少 yt-dlp，无法下载该平台视频。')
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_prefix = output_path.with_name(f'.{output_path.stem}.ytdlp.tmp')
    for old in output_path.parent.glob(tmp_prefix.name + '*'):
        old.unlink(missing_ok=True)
    tpl = 'download:WVR_PROG|%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s'
    line_handler = _make_ytdlp_line_handler(on_progress, stage_prefix='正在下载视频')
    try:
        completed = _run_cancellable(
            [
                ytdlp,
                *_ytdlp_proxy_args(),
                '--no-playlist',
                '--newline',
                '--progress',
                '--progress-template', tpl,
                '--concurrent-fragments', '8',
                '--max-filesize', max_filesize,
                '--merge-output-format', 'mp4',
                '-f', 'bestvideo[ext=mp4][vcodec^=avc1][height<=1080]+bestaudio[ext=m4a]/bestvideo[ext=mp4][height<=1080]+bestaudio/best[ext=mp4][height<=1080]/bestvideo[height<=1080]+bestaudio/best',
                '-o', f'{tmp_prefix}.%(ext)s',
                '--', url,
            ],
            timeout=timeout,
            cancel_event=cancel_event,
            on_line=line_handler,
        )
        if completed.returncode != 0:
            err = (completed.stderr or '').strip()
            if re.search(r'private|protected|login|cookies|sign in|NSFW|age', err, re.IGNORECASE):
                raise ValueError('yt-dlp 下载失败：该视频可能需要登录或受权限限制。')
            raise ValueError('yt-dlp 下载视频失败，请确认原视频可正常播放。')
        candidates = [
            p for p in output_path.parent.glob(tmp_prefix.name + '.*')
            if p.is_file() and not p.name.endswith('.part') and not p.name.endswith('.ytdl')
        ]
        if not candidates:
            raise ValueError('yt-dlp 未产生可用视频文件。')
        # Prefer merged mp4 if multiple files exist temporarily.
        mp4s = [p for p in candidates if p.suffix.lower() == '.mp4']
        chosen = mp4s[0] if mp4s else candidates[0]
        chosen.replace(output_path)
        try:
            output_path.chmod(0o644)
        except OSError:
            pass
        return output_path
    finally:
        for leftover in output_path.parent.glob(tmp_prefix.name + '*'):
            leftover.unlink(missing_ok=True)
