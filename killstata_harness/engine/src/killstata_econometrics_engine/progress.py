"""单行节流进度输出：向 stderr 发射 KS_PROGRESS JSON 事件，绝不抛出异常中断主计算。"""
from __future__ import annotations

import json
import math
import sys
import time
from typing import Any
import weakref

_MIN_INTERVAL_S = 0.15
_MAX_TRACKED_KEYS = 256
# key = (stage, stream_id) -> (last_emit_monotonic, last_current, stream_ref_or_none)
_LAST_EMIT: dict[tuple[str, int], tuple[float, int, Any]] = {}


def _sanitize_text(value: Any, max_len: int = 160) -> str:
    text = str(value).replace("\r", " ").replace("\n", " ").strip()
    return text[:max_len]


def _make_stream_ref(stream: Any) -> Any:
    try:
        return weakref.ref(stream)
    except TypeError:
        return None


def reset_progress_throttle() -> None:
    """清空节流状态缓存（主要供单元测试使用）。"""
    _LAST_EMIT.clear()


def emit_progress(
    stage: str,
    label: str,
    current: int,
    total: int,
    started_at: float | None = None,
    stream: Any = None,
) -> bool:
    """向 stream（默认 sys.stderr）输出单行 KS_PROGRESS JSON；返回本次是否实际写出。

    规则：
    - 同一 (stage, stream) 两次非首末步发射间隔至少 0.15s；
    - 首步与末步（total > 0 且 current >= total）强制发射；
    - 任何序列化或 I/O 异常均静默吞掉并返回 False，绝不影响主计算。
    """
    try:
        target = sys.stderr if stream is None else stream
        if target is None:
            return False

        stage_str = _sanitize_text(stage, max_len=64)
        label_str = _sanitize_text(label, max_len=160)
        cur = max(0, int(current))
        tot = max(0, int(total))
        now = time.monotonic()

        key = (stage_str, id(target))
        prev = _LAST_EMIT.get(key)
        same_stream = prev is not None and (prev[2] is None or prev[2]() is target)
        is_last = tot > 0 and cur >= tot
        is_first = not same_stream or cur <= 0 or (prev is not None and cur < prev[1])

        if not is_first and not is_last and prev is not None and (now - prev[0]) < _MIN_INTERVAL_S:
            return False

        eta_s: float | None = None
        if is_last:
            eta_s = 0.0
        elif started_at is not None and not isinstance(started_at, bool):
            start_f = float(started_at)
            if math.isfinite(start_f) and cur > 0 and tot > cur:
                elapsed = max(0.0, now - start_f)
                eta_val = elapsed * (tot - cur) / cur
                if math.isfinite(eta_val):
                    eta_s = round(eta_val, 2)

        payload = {
            "stage": stage_str,
            "label": label_str,
            "current": cur,
            "total": tot,
            "eta_s": eta_s,
        }
        line = "KS_PROGRESS " + json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
        target.write(line)
        flush = getattr(target, "flush", None)
        if callable(flush):
            flush()

        if is_last:
            _LAST_EMIT.pop(key, None)
        else:
            if len(_LAST_EMIT) >= _MAX_TRACKED_KEYS and key not in _LAST_EMIT:
                _LAST_EMIT.clear()
            _LAST_EMIT[key] = (now, cur, _make_stream_ref(target))
        return True
    except Exception:
        return False
