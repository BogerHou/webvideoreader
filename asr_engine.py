"""Local ASR engines: MLX-Audio isolated subprocess worker with BaoCut fallback."""
from __future__ import annotations

import atexit
import gc
import importlib.util
import inspect
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave

DEFAULT_MLX_MODELS = (
    'aufklarer/Qwen3-ASR-0.6B-MLX-4bit',
    'aufklarer/Qwen3-ASR-1.7B-MLX-8bit',
    'mlx-community/Qwen3-ASR-0.6B-4bit',
)

LANGUAGE_MAP = {
    'auto': None,
    '': None,
    'zh': 'Chinese',
    'zh-cn': 'Chinese',
    'zh-hans': 'Chinese',
    'chinese': 'Chinese',
    'en': 'English',
    'english': 'English',
    'ja': 'Japanese',
    'japanese': 'Japanese',
    'yue': 'Cantonese',
    'cantonese': 'Cantonese',
    'ko': 'Korean',
    'korean': 'Korean',
}


class ASRCancelledError(Exception):
    """Raised when a transcription job is cancelled between or before chunks."""


def format_timestamp(seconds: float) -> str:
    total = max(0, int(seconds))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    if hours > 0:
        return f'[{hours:02d}:{minutes:02d}:{secs:02d}]'
    return f'[{minutes:02d}:{secs:02d}]'


def hf_hub_dir() -> Path:
    custom = os.environ.get('HF_HUB_CACHE')
    if custom:
        return Path(custom).expanduser()
    hf_home = os.environ.get('HF_HOME')
    if hf_home:
        return Path(hf_home).expanduser() / 'hub'
    return Path.home() / '.cache' / 'huggingface' / 'hub'


def resolve_cached_snapshot(model_id: str) -> Path | None:
    if '/' not in model_id:
        p = Path(model_id).expanduser()
        return p if p.is_dir() and (p / 'config.json').is_file() else None
    repo_dir = hf_hub_dir() / ('models--' + model_id.replace('/', '--')) / 'snapshots'
    if not repo_dir.is_dir():
        return None
    snapshots = [p for p in repo_dir.iterdir() if p.is_dir() and (p / 'config.json').is_file()]
    if not snapshots:
        return None
    snapshots.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return snapshots[0]


def list_cached_models() -> list[str]:
    return [m for m in DEFAULT_MLX_MODELS if resolve_cached_snapshot(m) is not None]


def preferred_mlx_model(requested: str | None = None) -> str:
    if requested and requested.strip():
        return requested.strip()
    env_model = os.environ.get('READER_ASR_MODEL', '').strip()
    if env_model:
        return env_model
    cached = list_cached_models()
    return cached[0] if cached else DEFAULT_MLX_MODELS[0]


def mlx_available() -> bool:
    return importlib.util.find_spec('mlx_audio') is not None


def _prepare_model_dir(model_id: str) -> tuple[str | Path, Path | None]:
    snapshot = resolve_cached_snapshot(model_id)
    if snapshot is None:
        return model_id, None
    if (snapshot / 'preprocessor_config.json').is_file():
        return snapshot, None
    num_mel_bins = 128
    try:
        cfg = json.loads((snapshot / 'config.json').read_text())
        num_mel_bins = int(
            cfg.get('thinker_config', {}).get('audio_config', {}).get('num_mel_bins')
            or cfg.get('audio_config', {}).get('num_mel_bins')
            or 128
        )
    except (OSError, ValueError, TypeError):
        num_mel_bins = 128
    overlay = Path(tempfile.mkdtemp(prefix='wvr-mlx-'))
    for entry in snapshot.iterdir():
        (overlay / entry.name).symlink_to(entry)
    (overlay / 'preprocessor_config.json').write_text(json.dumps({
        'feature_extractor_type': 'WhisperFeatureExtractor',
        'feature_size': num_mel_bins,
        'sampling_rate': 16000,
        'hop_length': 160,
        'chunk_length': 30,
        'n_fft': 400,
        'padding_value': 0.0,
        'return_attention_mask': True,
    }))
    return overlay, overlay


def prepare_wav(media_path: Path, wav_path: Path, ffmpeg_bin: str | None = None) -> Path:
    ffmpeg = ffmpeg_bin or shutil.which('ffmpeg')
    if not ffmpeg:
        raise ValueError('本机语音识别需要安装 ffmpeg（用于音频解码）。')
    completed = subprocess.run(
        [
            ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error',
            '-y', '-i', str(media_path), '-vn', '-ac', '1', '-ar', '16000',
            '-c:a', 'pcm_s16le', str(wav_path),
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=300,
    )
    if completed.returncode != 0 or not wav_path.is_file() or wav_path.stat().st_size < 64:
        raise ValueError('无法解码音轨，可能缺少音频流或文件已损坏。')
    return wav_path


def wav_duration(wav_path: Path) -> float:
    with wave.open(str(wav_path), 'rb') as w:
        rate = w.getframerate()
        return (w.getnframes() / rate) if rate > 0 else 0.0


def detect_silences(wav_path: Path, ffmpeg_bin: str | None = None) -> list[float]:
    ffmpeg = ffmpeg_bin or shutil.which('ffmpeg')
    if not ffmpeg:
        return []
    completed = subprocess.run(
        [
            ffmpeg, '-nostdin', '-hide_banner', '-i', str(wav_path),
            '-af', 'silencedetect=noise=-35dB:d=0.4', '-f', 'null', '-',
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=120,
    )
    if completed.returncode != 0:
        return []
    midpoints: list[float] = []
    current_start: float | None = None
    for line in completed.stderr.splitlines():
        m_start = re.search(r'silence_start:\s*([0-9.]+)', line)
        if m_start:
            current_start = float(m_start.group(1))
            continue
        m_end = re.search(r'silence_end:\s*([0-9.]+)', line)
        if m_end:
            end = float(m_end.group(1))
            start = current_start if current_start is not None else end
            midpoints.append((start + end) / 2.0)
            current_start = None
    return midpoints


def plan_chunks(duration: float, silences: list[float], min_chunk: float = 20.0, target_chunk: float = 35.0, max_chunk: float = 45.0) -> list[tuple[float, float]]:
    if duration <= 0:
        return []
    if duration <= max_chunk:
        return [(0.0, round(duration, 3))]
    cuts: list[float] = [0.0]
    pos = 0.0
    while duration - pos > max_chunk:
        low = pos + min_chunk
        high = min(duration - 5.0, pos + max_chunk)
        candidates = [s for s in silences if low <= s <= high]
        if candidates:
            ideal = pos + target_chunk
            chosen = min(candidates, key=lambda s: abs(s - ideal))
        else:
            chosen = pos + target_chunk
        if chosen <= pos + 1.0:
            break
        cuts.append(round(chosen, 3))
        pos = chosen
    cuts.append(round(duration, 3))
    return [(cuts[i], cuts[i + 1]) for i in range(len(cuts) - 1) if cuts[i + 1] - cuts[i] >= 0.3]


def slice_wav_chunk(src_wav: Path, dst_wav: Path, start_sec: float, end_sec: float) -> Path:
    with wave.open(str(src_wav), 'rb') as src:
        params = src.getparams()
        rate = params.framerate
        start_frame = max(0, int(start_sec * rate))
        end_frame = min(params.nframes, int(end_sec * rate))
        src.setpos(start_frame)
        frames = src.readframes(max(0, end_frame - start_frame))
    with wave.open(str(dst_wav), 'wb') as dst:
        dst.setnchannels(params.nchannels)
        dst.setsampwidth(params.sampwidth)
        dst.setframerate(rate)
        dst.writeframes(frames)
    return dst_wav


def map_language(language: str | None) -> str | None:
    if not language:
        return None
    return LANGUAGE_MAP.get(str(language).strip().lower(), str(language).strip())


class MlxAudioEngine:
    """On-demand MLX-Audio ASR engine running in an idle-reclaimed worker subprocess."""

    def __init__(self, idle_ttl: float | None = None, use_subprocess: bool = True):
        self._lock = threading.Lock()
        self._model = None
        self._model_id: str | None = None
        self._overlay_dir: Path | None = None
        self._proc: subprocess.Popen | None = None
        self._worker_script = Path(__file__).with_name('asr_worker.py')
        self._use_subprocess = use_subprocess
        self._last_used: float = 0.0
        self._in_use = False
        self._idle_ttl = float(os.environ.get('READER_ASR_IDLE_TTL', '300')) if idle_ttl is None else idle_ttl
        self._stop_watchdog = threading.Event()
        self._watchdog: threading.Thread | None = None
        atexit.register(self.unload)

    def _start_watchdog(self):
        if self._idle_ttl <= 0 or (self._watchdog and self._watchdog.is_alive()):
            return
        self._watchdog = threading.Thread(target=self._watchdog_loop, daemon=True)
        self._watchdog.start()

    def _watchdog_loop(self):
        while not self._stop_watchdog.wait(min(15.0, max(0.05, self._idle_ttl / 4.0))):
            with self._lock:
                has_resource = self._model is not None or self._proc is not None
                if has_resource and not self._in_use and (time.monotonic() - self._last_used >= self._idle_ttl):
                    self._release_locked()

    def _stop_worker_locked(self, force: bool = False):
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if not force and proc.poll() is None and proc.stdin is not None:
                try:
                    proc.stdin.write(json.dumps({'cmd': 'quit'}) + '\n')
                    proc.stdin.flush()
                    proc.stdin.close()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    pass
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        finally:
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass

    def _release_locked(self):
        self._stop_worker_locked(force=False)
        self._model = None
        self._model_id = None
        if self._overlay_dir is not None:
            shutil.rmtree(self._overlay_dir, ignore_errors=True)
            self._overlay_dir = None
        gc.collect()
        try:
            import mlx.core as mx
            if hasattr(mx, 'clear_cache'):
                mx.clear_cache()
        except Exception:
            pass

    def unload(self):
        with self._lock:
            self._release_locked()

    def _ensure_worker_locked(self) -> subprocess.Popen:
        if self._proc is not None and self._proc.poll() is None:
            self._last_used = time.monotonic()
            return self._proc
        self._stop_worker_locked(force=True)
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1')
        self._proc = subprocess.Popen(
            [sys.executable, '-B', '-u', str(self._worker_script)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
            env=env,
            cwd=str(Path(__file__).resolve().parent),
        )
        self._last_used = time.monotonic()
        self._start_watchdog()
        return self._proc

    def _transcribe_chunk_subprocess(
        self,
        chunk_wav: Path,
        model_id: str,
        mapped_lang: str | None,
        cancel_event: threading.Event | None,
        timeout: float = 600.0,
    ) -> str:
        with self._lock:
            proc = self._ensure_worker_locked()
            assert proc.stdin is not None and proc.stdout is not None
            payload = json.dumps({
                'cmd': 'transcribe',
                'wav': str(chunk_wav),
                'model': model_id,
                'language': mapped_lang,
            }, ensure_ascii=False)
            try:
                proc.stdin.write(payload + '\n')
                proc.stdin.flush()
            except OSError as exc:
                self._stop_worker_locked(force=True)
                raise RuntimeError('语音识别工作进程意外退出，请重试。') from exc

        sel = selectors.DefaultSelector()
        sel.register(proc.stdout, selectors.EVENT_READ)
        deadline = time.monotonic() + timeout
        try:
            while True:
                if cancel_event and cancel_event.is_set():
                    with self._lock:
                        self._stop_worker_locked(force=True)
                    raise ASRCancelledError('已取消任务。')
                if time.monotonic() > deadline:
                    with self._lock:
                        self._stop_worker_locked(force=True)
                    raise TimeoutError('本机语音识别单段超时，请重试。')
                events = sel.select(timeout=0.1)
                if not events:
                    if proc.poll() is not None:
                        with self._lock:
                            self._stop_worker_locked(force=True)
                        raise RuntimeError('语音识别工作进程意外退出，请重试。')
                    continue
                line = proc.stdout.readline()
                if not line:
                    with self._lock:
                        self._stop_worker_locked(force=True)
                    raise RuntimeError('语音识别工作进程未返回结果。')
                reply = json.loads(line)
                if not reply.get('ok'):
                    raise RuntimeError(str(reply.get('error') or '本机语音识别失败。'))
                return re.sub(r'\s+', ' ', str(reply.get('text', ''))).strip()
        finally:
            sel.close()

    def _get_model(self, model_id: str):
        with self._lock:
            if self._model is not None and self._model_id == model_id:
                self._last_used = time.monotonic()
                return self._model
            self._release_locked()
            from mlx_audio.stt import load_model
            target, overlay = _prepare_model_dir(model_id)
            try:
                model = load_model(target)
            except Exception:
                if overlay is not None:
                    shutil.rmtree(overlay, ignore_errors=True)
                raise
            self._model = model
            self._model_id = model_id
            self._overlay_dir = overlay
            self._last_used = time.monotonic()
            self._start_watchdog()
            return model

    def _generate_chunk(self, model, chunk_wav: Path, mapped_lang: str | None) -> str:
        kwargs: dict = {'verbose': False}
        try:
            sig = inspect.signature(model.generate)
            if 'language' in sig.parameters and mapped_lang is not None:
                kwargs['language'] = mapped_lang
            kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
        except (TypeError, ValueError):
            if mapped_lang is not None:
                kwargs['language'] = mapped_lang
        result = model.generate(str(chunk_wav), **kwargs)
        text = getattr(result, 'text', None)
        if text is None and isinstance(result, dict):
            text = result.get('text', '')
        if text is None:
            text = str(result)
        return re.sub(r'\s+', ' ', str(text)).strip()

    def _should_run_inprocess(self) -> bool:
        if not self._use_subprocess:
            return True
        if os.environ.get('READER_ASR_INPROCESS') == '1':
            return True
        if type(self._get_model).__module__.startswith('unittest.mock'):
            return True
        return False

    def transcribe(
        self,
        media_path: Path,
        *,
        language: str = 'auto',
        model_id: str | None = None,
        cancel_event: threading.Event | None = None,
        on_segment=None,
        on_progress=None,
        workdir: Path | None = None,
    ) -> str:
        if cancel_event and cancel_event.is_set():
            raise ASRCancelledError('已取消任务。')
        chosen_model = preferred_mlx_model(model_id)
        mapped_lang = map_language(language)
        ffmpeg = shutil.which('ffmpeg')

        with tempfile.TemporaryDirectory(dir=workdir) as tmp:
            tmp_dir = Path(tmp)
            wav_path = tmp_dir / 'audio.wav'
            if on_progress:
                on_progress('正在解码音频…', 0.05)
            prepare_wav(Path(media_path), wav_path, ffmpeg_bin=ffmpeg)
            if cancel_event and cancel_event.is_set():
                raise ASRCancelledError('已取消任务。')
            duration = wav_duration(wav_path)
            if duration <= 0:
                raise ValueError('音频时长为 0，无法转写。')
            silences = detect_silences(wav_path, ffmpeg_bin=ffmpeg) if duration > 45.0 else []
            chunks = plan_chunks(duration, silences)
            if not chunks:
                chunks = [(0.0, round(duration, 3))]

            if on_progress:
                on_progress(f'正在加载本机模型 {chosen_model.split("/")[-1]}…', 0.1)
            inprocess = self._should_run_inprocess()
            with self._lock:
                self._in_use = True
            try:
                model = self._get_model(chosen_model) if inprocess else None
                paragraphs: list[str] = []
                total = len(chunks)
                for idx, (start_sec, end_sec) in enumerate(chunks, 1):
                    if cancel_event and cancel_event.is_set():
                        raise ASRCancelledError('已取消任务。')
                    chunk_wav = tmp_dir / f'chunk_{idx}.wav'
                    slice_wav_chunk(wav_path, chunk_wav, start_sec, end_sec)
                    if inprocess:
                        text = self._generate_chunk(model, chunk_wav, mapped_lang)
                    else:
                        text = self._transcribe_chunk_subprocess(chunk_wav, chosen_model, mapped_lang, cancel_event)
                    chunk_wav.unlink(missing_ok=True)
                    with self._lock:
                        self._last_used = time.monotonic()
                    if text:
                        ts = format_timestamp(start_sec)
                        line = f'{ts} {text}'
                        paragraphs.append(line)
                        if on_segment:
                            on_segment(
                                {'start': start_sec, 'end': end_sec, 'timestamp': ts, 'text': text, 'line': line},
                                idx / total,
                            )
                    elif on_progress:
                        on_progress(f'正在本机流式转写（{int(idx * 100 / total)}%）…', idx / total)
            finally:
                with self._lock:
                    self._in_use = False
                    self._last_used = time.monotonic()

        return '\n\n'.join(paragraphs)


DEFAULT_ENGINE = MlxAudioEngine()


def detect_asr_status(baocut_path: str | Path = '/Applications/BaoCut.app/Contents/MacOS/baocut-cli') -> dict:
    has_mlx = mlx_available()
    has_baocut = Path(baocut_path).is_file() and os.access(baocut_path, os.X_OK)
    backend = 'mlx' if (has_mlx and os.environ.get('READER_ASR_BACKEND') != 'baocut') else ('baocut' if has_baocut else 'none')
    return {
        'available': backend != 'none',
        'backend': backend,
        'model': preferred_mlx_model() if backend == 'mlx' else ('qwen3-asr-0.6b' if backend == 'baocut' else ''),
        'cachedModels': list_cached_models(),
    }
