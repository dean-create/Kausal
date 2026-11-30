"""手写估计量的验证：交付自己写的估计量时，必须附两份验证文件（Gateway 在交付时检查，缺了就拒绝）。

- recovery_check：在已知真值的模拟数据上反复估计，平均估计值要能恢复真值（偏差不超过你声明的容差）。
- crosscheck：在同一份数据上，与另一套独立实现（另一个库，或退化成已有库能算的简化情形）的结果对照。

两个文件都不含时间戳，种子固定，复现时逐字节一致。Gateway 会重新核对文件内部的数字是否自洽
（passed 必须等于按里面的数字重新算出的结论）；它检查不了“验证设计本身合不合理”，这一点要由人判断。
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .errors import EngineError

SCHEMA = "validation"
MIN_REPS = 50


def _write(doc: dict[str, Any], path: str | Path) -> Path:
    out = Path(path); out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")
    return out


def recovery_check(estimator: Callable[[Any], float], simulate: Callable[[np.random.Generator], Any], truth: float, *, tol: float, reps: int = 200,
                   seed: int = 20240601, name: str = "估计量", path: str | Path | None = None) -> dict[str, Any]:
    """simulate(rng) 返回一份已知真值 truth 的模拟数据；estimator(data) 返回一个估计值。"""
    if reps < MIN_REPS:
        raise EngineError("INVALID_ARGUMENT", f"reps 至少 {MIN_REPS}（太少的模拟说明不了什么）。", field="reps")
    if not (tol > 0 and math.isfinite(tol)):
        raise EngineError("INVALID_ARGUMENT", "tol 必须是正数，并且要在看到模拟结果之前定下来。", field="tol")
    est = np.array([float(estimator(simulate(np.random.default_rng(seed + i)))) for i in range(reps)])
    if not np.isfinite(est).all():
        raise EngineError("METHOD_EXECUTION_FAILED", f"{int((~np.isfinite(est)).sum())} 次模拟里估计量返回了非有限值，先修估计量。")
    mean = float(est.mean()); sd = float(est.std(ddof=1)); bias = mean - float(truth)
    doc = {"schema": SCHEMA, "version": 1, "kind": "recovery", "name": str(name)[:120], "truth": float(truth), "reps": int(reps), "seed": int(seed), "tol": float(tol),
           "mean_estimate": mean, "sd": sd, "bias": bias, "mc_se_of_mean": sd / math.sqrt(reps), "passed": bool(abs(bias) <= tol)}
    if path is not None:
        _write(doc, path)
    return doc


def crosscheck(value: float, reference: float, *, tol: float, name: str = "估计量", reference_name: str = "对照实现", path: str | Path | None = None) -> dict[str, Any]:
    if not (tol > 0 and math.isfinite(tol)):
        raise EngineError("INVALID_ARGUMENT", "tol 必须是正数。", field="tol")
    for label, v in (("value", value), ("reference", reference)):
        if not math.isfinite(float(v)):
            raise EngineError("INVALID_ARGUMENT", f"{label} 不是有限数。", field=label)
    doc = {"schema": SCHEMA, "version": 1, "kind": "crosscheck", "name": str(name)[:120], "reference_name": str(reference_name)[:120], "value": float(value), "reference": float(reference),
           "tol": float(tol), "abs_diff": abs(float(value) - float(reference)), "passed": bool(abs(float(value) - float(reference)) <= tol)}
    if path is not None:
        _write(doc, path)
    return doc


def check_validation(doc: Any) -> list[str]:
    """校验一份验证文件的结构与自洽：passed 必须等于按里面数字重新算出的结论。Gateway 用同样的规则在 TypeScript 里再核对一遍。"""
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA or doc.get("version") != 1:
        return ["不是验证文件（schema 不对）"]
    num = lambda k: isinstance(doc.get(k), (int, float)) and not isinstance(doc.get(k), bool) and math.isfinite(doc[k])
    out: list[str] = []
    if doc.get("kind") == "recovery":
        for k in ("truth", "reps", "tol", "mean_estimate", "bias"):
            if not num(k): out.append(f"缺少数值字段 {k}")
        if not out:
            if doc["reps"] < MIN_REPS: out.append(f"reps {doc['reps']} 少于 {MIN_REPS}")
            if abs(doc["bias"] - (doc["mean_estimate"] - doc["truth"])) > 1e-9 * max(1.0, abs(doc["truth"])): out.append("bias 与 mean_estimate-truth 对不上")
            if doc.get("passed") != (abs(doc["bias"]) <= doc["tol"]): out.append("passed 与按数字重新算出的结论不一致")
    elif doc.get("kind") == "crosscheck":
        for k in ("value", "reference", "tol", "abs_diff"):
            if not num(k): out.append(f"缺少数值字段 {k}")
        if not out:
            if abs(doc["abs_diff"] - abs(doc["value"] - doc["reference"])) > 1e-9 * max(1.0, abs(doc["value"])): out.append("abs_diff 与 |value-reference| 对不上")
            if doc.get("passed") != (abs(doc["value"] - doc["reference"]) <= doc["tol"]): out.append("passed 与按数字重新算出的结论不一致")
    else:
        out.append("kind 必须是 recovery 或 crosscheck")
    return out
