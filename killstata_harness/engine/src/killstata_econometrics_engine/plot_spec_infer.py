"""事件研究结果自动识别与 kausal_plot_spec@1 轻量构造（纯标准库，严守 Guard 4 惰性导入）。"""
from __future__ import annotations

import math
import re
from typing import Any

from .plot_spec import build_event_study_spec

__all__ = ["parse_event_period", "infer_event_study_plot_spec", "maybe_attach_event_study_plot_spec"]

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_EVENT_PATSY_RE = re.compile(
    r"\bC\(\s*(?:[^()]|\([^()]*\))*(?:rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|period|tau|\bk\b|\bt\b)(?:[^()]|\([^()]*\))*\)\s*\[\s*T\.?\s*([+\-\u2212]?\d{1,5})(?:\.0+)?\s*\]",
    re.I,
)
_EVENT_DOUBLE_COLON_RE = re.compile(
    r"(?:^|[\s_:.[\](,])(?:t|rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|k|period|tau)(?:[^:[\]]*\))?\s*::\s*([+\-\u2212]?\d{1,5})(?:\.0+)?(?:$|[\s_:[\]),*]|\.(?!\d))",
    re.I,
)
_EVENT_BRACKET_RE = re.compile(
    r"(?:^|[\s_:.[\](,])(?:t|rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|k|period|tau)\s*\[\s*(?:T\.?\s*)?([+\-\u2212]?\d{1,5})(?:\.0+)?\s*\]",
    re.I,
)
_EVENT_SIMPLE_RE = re.compile(
    r"(?:^|[\s_:.[\](,])(?:t|rel(?:_[a-z]+)?|event(?:_[a-z]+)?|evt(?:_[a-z]+)?|es(?:_[a-z]+)?|k|period|tau)\s*[:=_]?\s*([+\-\u2212]?\d{1,5})(?:\.0+)?(?:$|[\s_:[\]),*]|\.(?!\d))",
    re.I,
)
_EVENT_PRE_RE = re.compile(r"(?:^|[\s:[\](,*])(?:pre|lead|before)_?m?(\d{1,5})(?:\.0+)?(?:$|[\s:[\]),*]|\.(?!\d))", re.I)
_EVENT_POST_RE = re.compile(r"(?:^|[\s:[\](,*])(?:post|lag|after)_?p?(\d{1,5})(?:\.0+)?(?:$|[\s:[\]),*]|\.(?!\d))", re.I)
_EVENT_MP_RE = re.compile(
    r"(?:^|[\s:[\](,*])(?:t|k|d|rel|rel_?time|evt|event|event_?time|did|tau)_?(m|p)(\d{1,5})(?:\.0+)?(?:$|[\s:[\]),*]|\.(?!\d))",
    re.I,
)
_EVENT_CURRENT_RE = re.compile(r"(?:^|[\s:*[\](,])current(?:$|[\s:*[\]),])", re.I)
_MAX_TERM_LEN = 120
_MAX_NAMED_OFFSET = 100
_MAX_PARSED_PERIOD_ABS = 10_000
_MAX_POINTS = 500


def parse_event_period(raw_name: str) -> int | None:
    """识别常见事件研究相对时期写法（兼容两位数期数、rel_es::-5、event_-9/+0、C(rel_time)[T.-3.0]、pre_3/post_2/current）。"""
    label = _CONTROL_RE.sub(" ", raw_name).strip()
    if len(label) >= 2 and label.startswith('"') and label.endswith('"'):
        label = label[1:-1].strip()
    label = label[:_MAX_TERM_LEN]
    if not label:
        return None
    for pat in (_EVENT_PATSY_RE, _EVENT_DOUBLE_COLON_RE, _EVENT_BRACKET_RE):
        m = pat.search(label)
        if m:
            n = int(m.group(1).replace("\u2212", "-"))
            return n if abs(n) <= _MAX_PARSED_PERIOD_ABS else None
    mp = _EVENT_MP_RE.search(label)
    if mp:
        n = int(mp.group(2))
        if n <= _MAX_NAMED_OFFSET:
            return 0 if n == 0 else (-n if mp.group(1).lower() == "m" else n)
    simple = _EVENT_SIMPLE_RE.search(label)
    if simple:
        n = int(simple.group(1).replace("\u2212", "-"))
        return n if abs(n) <= _MAX_PARSED_PERIOD_ABS else None
    pre = _EVENT_PRE_RE.search(label)
    if pre:
        n = int(pre.group(1))
        if n <= _MAX_NAMED_OFFSET:
            return 0 if n == 0 else -n
    post = _EVENT_POST_RE.search(label)
    if post:
        n = int(post.group(1))
        if n <= _MAX_NAMED_OFFSET:
            return n
    return 0 if _EVENT_CURRENT_RE.search(label) else None


def infer_event_study_plot_spec(rec: dict[str, Any]) -> dict[str, Any] | None:
    """从 save_result 记录系数中提取 >=2 个独立事件期并构造 kausal_plot_spec@1（不混入普通控制变量）。"""
    coefs = rec.get("coefficients")
    if not isinstance(coefs, dict):
        return None
    names, ests, ses = coefs.get("names"), coefs.get("estimate"), coefs.get("std_error")
    if not (isinstance(names, list) and isinstance(ests, list) and isinstance(ses, list)):
        return None
    points: list[dict[str, Any]] = []
    periods: set[int] = set()
    for i in range(min(len(names), len(ests), len(ses))):
        if len(points) >= _MAX_POINTS:
            break
        raw_name, est, se = names[i], ests[i], ses[i]
        if not isinstance(raw_name, str) or type(est) not in (int, float) or type(se) not in (int, float):
            continue
        f_est, f_se = float(est), float(se)
        if not (math.isfinite(f_est) and math.isfinite(f_se) and f_se >= 0.0):
            continue
        period = parse_event_period(raw_name)
        if period is None:
            continue
        sanitized = _CONTROL_RE.sub(" ", raw_name).strip()
        if len(sanitized) >= 2 and sanitized.startswith('"') and sanitized.endswith('"'):
            sanitized = sanitized[1:-1].strip()
        clean_label = sanitized[:80]
        if not clean_label:
            continue
        periods.add(period)
        pt: dict[str, Any] = {"label": clean_label, "period": period, "estimate": f_est, "se": f_se}
        if f_est == 0.0 and f_se == 0.0:
            pt["isRef"] = True
        points.append(pt)
    if len(periods) < 2:
        return None
    raw_title = rec.get("label")
    clean_title = _CONTROL_RE.sub(" ", raw_title).strip()[:160] if isinstance(raw_title, str) else ""
    return build_event_study_spec(points, title=clean_title or None)


def maybe_attach_event_study_plot_spec(rec: dict[str, Any]) -> None:
    """若结果尚未显式携带 extra.plot_spec 且包含事件研究动态期系数，原地附加轻量合法 plot_spec；绝不阻断合法结果落盘。"""
    extra = rec.get("extra")
    if isinstance(extra, dict) and "plot_spec" in extra:
        return
    try:
        spec = infer_event_study_plot_spec(rec)
    except Exception:
        return
    if spec is None:
        return
    if extra is None:
        rec["extra"] = {"plot_spec": spec}
    elif isinstance(extra, dict):
        extra["plot_spec"] = spec
