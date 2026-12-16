"""On-demand MLX-Audio ASR subprocess worker.

Runs in an isolated child process so server.py stays ~30 MB when idle
and macOS reclaims 100% of MLX/Transformers memory when this worker exits.
"""
from __future__ import annotations

import atexit
import gc
import inspect
import json
import os
from pathlib import Path
import re
import shutil
import sys

# Redirect stdout (fd 1) to stderr (fd 2) before importing MLX/Transformers so
# library logs never corrupt the JSON-lines protocol on proto_out.
_PROTO_FD = os.dup(1)
os.dup2(2, 1)
sys.stdout = sys.stderr
_PROTO_OUT = os.fdopen(_PROTO_FD, 'w', encoding='utf-8', buffering=1)

import asr_engine  # noqa: E402


def main() -> int:
    loaded_model = None
    loaded_id: str | None = None
    overlay_dir: Path | None = None

    def cleanup():
        nonlocal loaded_model, loaded_id, overlay_dir
        loaded_model = None
        loaded_id = None
        if overlay_dir is not None:
            shutil.rmtree(overlay_dir, ignore_errors=True)
            overlay_dir = None
        gc.collect()
        try:
            import mlx.core as mx
            if hasattr(mx, 'clear_cache'):
                mx.clear_cache()
        except Exception:
            pass

    atexit.register(cleanup)

    while True:
        raw_line = sys.stdin.readline()
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError as exc:
            _PROTO_OUT.write(json.dumps({'ok': False, 'error': f'Invalid request: {exc}'}, ensure_ascii=False) + '\n')
            continue

        cmd = req.get('cmd')
        if cmd == 'quit':
            cleanup()
            _PROTO_OUT.write(json.dumps({'ok': True, 'quit': True}) + '\n')
            return 0

        if cmd != 'transcribe':
            _PROTO_OUT.write(json.dumps({'ok': False, 'error': f'Unknown command: {cmd}'}, ensure_ascii=False) + '\n')
            continue

        try:
            model_id = str(req['model'])
            wav_path = str(req['wav'])
            mapped_lang = req.get('language')

            if loaded_model is None or loaded_id != model_id:
                cleanup()
                from mlx_audio.stt import load_model
                target, new_overlay = asr_engine._prepare_model_dir(model_id)
                try:
                    loaded_model = load_model(target)
                except Exception:
                    if new_overlay is not None:
                        shutil.rmtree(new_overlay, ignore_errors=True)
                    raise
                loaded_id = model_id
                overlay_dir = new_overlay

            kwargs: dict = {'verbose': False}
            try:
                sig = inspect.signature(loaded_model.generate)
                if 'language' in sig.parameters and mapped_lang is not None:
                    kwargs['language'] = mapped_lang
                kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
            except (TypeError, ValueError):
                if mapped_lang is not None:
                    kwargs['language'] = mapped_lang

            result = loaded_model.generate(wav_path, **kwargs)
            text = getattr(result, 'text', None)
            if text is None and isinstance(result, dict):
                text = result.get('text', '')
            if text is None:
                text = str(result)
            clean_text = re.sub(r'\s+', ' ', str(text)).strip()
            _PROTO_OUT.write(json.dumps({'ok': True, 'text': clean_text}, ensure_ascii=False) + '\n')
        except Exception as exc:
            _PROTO_OUT.write(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False) + '\n')

    cleanup()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
