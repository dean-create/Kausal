"""研究决定账本与样本流转：把“怎么筛样本、怎么构造变量、怎么处理缺失”这类隐形决定记成结构化文件。

- record_decision：把一条研究决定追加到 ledger/decisions.jsonl（当前目录下；产品里就是输出目录）。
  Gateway 收集它，并自行判定“谁做的决定”：模型在这里写的 decided_by 不算数，只有 user_quote
  （用户原话）经 Gateway 核对确为用户所说时才记为“用户决定”，否则一律记为“模型默认”。
- SampleFlow：样本流转表。每一步记录前后行数与原因，保存成 sample_flow.json（不含时间戳，复现时逐字节一致）。
  交付估计结果时后端要求带这份文件，并核对它前后衔接、最终样本不少于模型实际使用的样本。

原则：只记录事实与理由，不替用户判断哪种处理更合适。
"""
from __future__ import annotations

from collections.abc import Mapping
import json
import math
from pathlib import Path
from typing import Any

from .dataprep import (
    MERGE_HOWS,
    RELATIONSHIPS,
    DataChecks as DataChecks,
    _checked_merge_core,
    _merge_lineage,
)
from .errors import EngineError

KINDS = ("sample_filter", "variable_construction", "missing_handling", "outliers", "treatment_definition", "main_spec", "inference", "estimation", "other")
LEDGER_FILE = Path("ledger") / "decisions.jsonl"
FLOW_SCHEMA = "sample_flow"
MAX_TEXT = 600
_MAX_INTEGER = 2**53 - 1
_MAX_METRICS_KEYS = 64
_MAX_METRIC_KEY_LEN = 64
_MAX_METRIC_STR_LEN = 120
_FORBIDDEN_METRIC_KEYS = frozenset({"__proto__", "constructor", "prototype"})
_MISSING = object()


def _clean(value: Any, field: str, required: bool = True) -> str:
    text = " ".join(str(value or "").split())
    if required and not text:
        raise EngineError("INVALID_ARGUMENT", f"{field} 不能为空。", field=field)
    return text[:MAX_TEXT]


def record_decision(kind: str, content: str, basis: str, *, impact: str | None = None, user_quote: str | None = None, root: str | Path | None = None) -> dict[str, Any]:
    """记录一条研究决定。

    kind：sample_filter / variable_construction / missing_handling / outliers / treatment_definition / main_spec / inference / other
    content：做了什么；basis：为什么（数据事实、文献、用户原话的出处）；impact：影响了多少行或哪个结果。
    user_quote：只有用户确实说过这句话才填，原样摘录；Gateway 会核对，对不上就按“模型默认”记。
    相同内容重复调用（脚本重跑）不会产生重复行。
    """
    if kind not in KINDS:
        raise EngineError("INVALID_ARGUMENT", f"kind 必须是 {', '.join(KINDS)} 之一。", field="kind")
    rec: dict[str, Any] = {"kind": kind, "content": _clean(content, "content"), "basis": _clean(basis, "basis")}
    if impact:
        rec["impact"] = _clean(impact, "impact", required=False)
    if user_quote:
        rec["user_quote"] = _clean(user_quote, "user_quote", required=False)
    path = Path(root or ".") / LEDGER_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(rec, ensure_ascii=False, sort_keys=True)
    existing = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    if line not in existing:
        with path.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    return rec


def _has_ctrl(text: str) -> bool:
    return any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in text)


def _is_nonneg_int(v: Any) -> bool:
    return type(v) is int and 0 <= v <= _MAX_INTEGER


def _is_pos_int(v: Any) -> bool:
    return type(v) is int and 1 <= v <= _MAX_INTEGER


def _sanitize_metrics(metrics: Any) -> dict[str, Any]:
    if not isinstance(metrics, Mapping):
        raise EngineError("INVALID_ARGUMENT", "metrics 必须是键值映射对象。", field="metrics")
    if len(metrics) > _MAX_METRICS_KEYS:
        raise EngineError("INVALID_ARGUMENT", f"metrics 键数量不能超过 {_MAX_METRICS_KEYS}。", field="metrics")
    out: dict[str, Any] = {}
    for raw_k, raw_v in metrics.items():
        if not isinstance(raw_k, str) or not raw_k.strip() or len(raw_k) > _MAX_METRIC_KEY_LEN or _has_ctrl(raw_k):
            raise EngineError("INVALID_ARGUMENT", f"metrics 键必须是有效短字符串（<= {_MAX_METRIC_KEY_LEN} 字符且不含控制字符）。", field="metrics")
        k = raw_k.strip()
        if k in _FORBIDDEN_METRIC_KEYS:
            raise EngineError("INVALID_ARGUMENT", f"metrics 键名不允许为保留属性：{k}。", field="metrics")
        if k in out:
            raise EngineError("INVALID_ARGUMENT", f"metrics 存在重复键：{k}。", field="metrics")
        v = raw_v
        if hasattr(v, "item") and not isinstance(v, (str, bytes, Mapping, list, tuple, set)):
            try:
                v = v.item()
            except Exception as exc:
                raise EngineError("INVALID_ARGUMENT", f"metrics['{k}'] 标量转换失败。", field="metrics") from exc
        if v is None or type(v) is bool:
            out[k] = v
        elif type(v) is int:
            if not -_MAX_INTEGER <= v <= _MAX_INTEGER:
                raise EngineError("INVALID_ARGUMENT", f"metrics['{k}'] 整数超出安全范围。", field="metrics")
            out[k] = v
        elif type(v) is float:
            if not math.isfinite(v):
                raise EngineError("INVALID_ARGUMENT", f"metrics['{k}'] 浮点数必须有限，不能为 NaN 或 Infinity。", field="metrics")
            out[k] = v
        elif type(v) is str:
            if len(v) > _MAX_METRIC_STR_LEN or _has_ctrl(v):
                raise EngineError("INVALID_ARGUMENT", f"metrics['{k}'] 字符串超过 {_MAX_METRIC_STR_LEN} 字符或包含控制字符。", field="metrics")
            out[k] = v
        else:
            raise EngineError("INVALID_ARGUMENT", f"metrics['{k}'] 仅支持扁平有限标量或短字符串，拒绝嵌套或非法类型：{type(v).__name__}。", field="metrics")
    return out


def _extract_right_flow_summary(right_flow: Any, right_rows: int) -> dict[str, Any]:
    if isinstance(right_flow, SampleFlow):
        src: Mapping[str, Any] = right_flow.as_dict()
    elif isinstance(right_flow, Mapping):
        src = right_flow
    else:
        raise EngineError("INVALID_ARGUMENT", "right_flow 必须是 SampleFlow 实例或包含 startRows/finalRows 的映射。", field="right_flow")
    start_r = src.get("startRows")
    final_r = src.get("finalRows")
    if not _is_nonneg_int(start_r) or not _is_nonneg_int(final_r):
        raise EngineError("INVALID_ARGUMENT", "right_flow 必须提供非负整数 startRows 与 finalRows。", field="right_flow")
    if final_r != right_rows:
        raise EngineError("SAMPLE_FLOW_BROKEN", f"右表样本流 finalRows（{final_r}）与参与合并的右表行数（{right_rows}）不一致。", field="right_flow")
    summary: dict[str, Any] = {"startRows": start_r, "finalRows": final_r}
    if "sourceRawRows" in src and src["sourceRawRows"] is not None:
        raw_r = src["sourceRawRows"]
        if not _is_pos_int(raw_r):
            raise EngineError("INVALID_ARGUMENT", "right_flow.sourceRawRows 必须是正安全整数。", field="right_flow")
        summary["sourceRawRows"] = raw_r
    return summary


def _extract_estimation_nobs(result: Any) -> int:
    if result is None or isinstance(result, (bool, int, float, str, bytes, list, tuple, set)):
        raise EngineError("INVALID_ARGUMENT", "result 必须是模型拟合对象、EconometricResult 或含 nobs 字段的结果字典。", field="result")
    is_mapping = isinstance(result, Mapping)
    raw: Any = _MISSING
    if is_mapping:
        if "nobs" in result:
            raw = result["nobs"]
        elif "n_obs" in result:
            raw = result["n_obs"]
    else:
        for attr in ("nobs", "_N", "n_obs"):
            val = getattr(result, attr, _MISSING)
            if val is not _MISSING and val is not None:
                raw = val
                break
        if raw is _MISSING:
            s_info = getattr(result, "sample_info", None)
            val = getattr(s_info, "n_obs", _MISSING) if s_info is not None else _MISSING
            if val is not _MISSING and val is not None:
                raw = val
        if raw is _MISSING:
            d_info = getattr(result, "data_info", None)
            if isinstance(d_info, Mapping) and "nobs" in d_info and d_info["nobs"] is not None:
                raw = d_info["nobs"]
    if raw is _MISSING or raw is None:
        raise EngineError("INVALID_ARGUMENT", "无法从估计结果提取正整数 nobs。", field="result")
    if isinstance(raw, bool) or type(raw).__name__ == "bool_":
        raise EngineError("INVALID_ARGUMENT", "估计结果 nobs 不能是布尔值。", field="result")
    if hasattr(raw, "item") and not isinstance(raw, (str, bytes, Mapping, list, tuple)):
        try:
            raw = raw.item()
        except Exception as exc:
            raise EngineError("INVALID_ARGUMENT", "估计结果 nobs 无法转换为整数。", field="result") from exc
    if isinstance(raw, bool):
        raise EngineError("INVALID_ARGUMENT", "估计结果 nobs 不能是布尔值。", field="result")
    if type(raw) is int:
        nobs = raw
    elif not is_mapping and type(raw) is float and math.isfinite(raw) and raw.is_integer():
        nobs = int(raw)
    else:
        raise EngineError("INVALID_ARGUMENT", f"估计结果 nobs 必须是正整数，收到 {raw!r}。", field="result")
    if not _is_pos_int(nobs):
        raise EngineError("INVALID_ARGUMENT", f"估计结果 nobs 必须是正安全整数，收到 {nobs}。", field="result")
    return nobs


class SampleFlow:
    """样本流转表。df 之后的每次筛选都经过它，行数变化就不会漏记。

        flow = SampleFlow(df, "CSMAR 原始表", key=["Stkcd", "year"])
        df = flow.keep(df, df.Typrep == "A", "只保留合并报表（Typrep=A）")
        df = flow.keep(df, df.ROA.notna(), "删除 ROA 缺失", kind="missing_handling")
        flow.save()   # 写出 sample_flow.json，交付时带上
    """

    def __init__(self, df: Any, name: str = "原始数据", key: list[str] | None = None, *, root: str | Path | None = None):
        self.root = Path(root or ".")
        self.name = _clean(name, "name")
        self.key = list(key) if key else None
        self.start = int(len(df))
        self.source_raw_rows: int | None = None
        attrs = getattr(df, "attrs", None)
        if isinstance(attrs, Mapping):
            receipt = attrs.get("read_receipt")
            if isinstance(receipt, Mapping):
                raw_r = receipt.get("raw_rows")
                if _is_pos_int(raw_r):
                    self.source_raw_rows = raw_r
        self.steps: list[dict[str, Any]] = []
        self.key_check: dict[str, Any] | None = None
        if self.key:
            missing = [k for k in self.key if k not in df.columns]
            if missing:
                raise EngineError("DATA_COLUMN_MISSING", f"键列不存在：{'、'.join(missing)}。现有列：{'、'.join(map(str, list(df.columns)[:30]))}", field="key")
            dup = int(df.duplicated(self.key, keep=False).sum())
            nulls = int(df[self.key].isna().any(axis=1).sum())
            self.key_check = {"key": self.key, "duplicated_rows": dup, "null_key_rows": nulls}

    @property
    def rows(self) -> int:
        return self.steps[-1]["after"] if self.steps else self.start

    def _add(
        self,
        reason: str,
        kind: str,
        before: int,
        after: int,
        impact_note: str | None = None,
        merge: dict[str, Any] | None = None,
        metrics: dict[str, Any] | None = None,
    ) -> None:
        if kind not in KINDS:
            raise EngineError("INVALID_ARGUMENT", f"kind 必须是 {', '.join(KINDS)} 之一。", field="kind")
        step: dict[str, Any] = {
            "reason": _clean(reason, "reason"),
            "kind": kind,
            "before": int(before),
            "after": int(after),
            "dropped": int(before) - int(after),
        }
        if merge is not None:
            step["merge"] = merge
        if metrics:
            step["metrics"] = metrics
        self.steps.append(step)
        record_decision(kind, step["reason"], f"样本流转：{self.name}", impact=f"{before} → {after} 行" + (f"（{impact_note}）" if impact_note else ""), root=self.root)

    def _record_merge_step(self, out: Any, lineage: dict[str, Any], reason: str, *, kind: str = "sample_filter") -> Any:
        impact_note = (
            f"右表 {lineage['rightName']} {lineage['rightRows']} 行；"
            f"匹配 {lineage['matched']}，仅左 {lineage['leftOnly']}，仅右 {lineage['rightOnly']}"
        )
        self._add(reason, kind, self.rows, int(len(out)), impact_note=impact_note, merge=lineage)
        return out

    def keep(self, df: Any, mask: Any, reason: str, *, kind: str = "sample_filter"):
        """保留 mask 为真的行，并记账。返回筛选后的 DataFrame。"""
        before = int(len(df))
        if before != self.rows:
            raise EngineError("SAMPLE_FLOW_BROKEN", f"样本流转断了：记录里当前是 {self.rows} 行，传入的数据有 {before} 行。筛选必须经过 flow.keep，不要在流转之外改行数。", field="df")
        out = df[mask]
        self._add(reason, kind, before, len(out))
        return out

    def note(
        self,
        df: Any,
        reason: str | None = None,
        *,
        kind: str = "variable_construction",
        metrics: Mapping[str, Any] | None = None,
    ):
        """记录不改变行数的决定（构造变量、转换单位、缩尾或非删行审计计数）。

        兼容两种调用：
        - flow.note(df, "说明", kind=..., metrics={...}) -> 返回 df（校验行数衔接）；
        - flow.note("步骤名", reason="说明", kind=..., metrics={...}) -> 按当前行数记录审计步骤并返回该步字典。
        """
        clean_metrics = _sanitize_metrics(metrics) if metrics is not None else None
        if isinstance(df, str):
            step_name = _clean(df, "step_name")
            step_reason = f"{step_name}：{_clean(reason, 'reason')}" if reason is not None else step_name
            n = self.rows
            self._add(step_reason, kind, n, n, metrics=clean_metrics)
            return dict(self.steps[-1])
        if isinstance(df, (bytes, bytearray)) or not hasattr(df, "__len__"):
            raise EngineError("INVALID_ARGUMENT", "note 第一个参数必须是 DataFrame 或步骤名字符串。", field="df")
        n = int(len(df))
        if n != self.rows:
            raise EngineError("SAMPLE_FLOW_BROKEN", f"样本流转断了：记录里当前是 {self.rows} 行，传入的数据有 {n} 行。", field="df")
        self._add(_clean(reason, "reason"), kind, n, n, metrics=clean_metrics)
        return df

    def record_estimation(
        self,
        result: Any,
        *,
        reason: str = "模型估计有效样本（剔除缺失/单例/分离观测）",
    ) -> dict[str, Any]:
        """从模型拟合对象/EconometricResult/结果字典回写估计有效样本量，闭环单例与分离观测剔除审计。"""
        nobs = _extract_estimation_nobs(result)
        if nobs > self.rows:
            raise EngineError(
                "SAMPLE_FLOW_BROKEN",
                f"模型估计有效样本数（{nobs}）超过样本流当前行数（{self.rows}）。",
                field="result",
            )
        self._add(reason, "estimation", self.rows, nobs)
        return dict(self.steps[-1])

    def rebase(self, df: Any, reason: str, *, kind: str = "sample_filter"):
        """记录一次行数可能增减的变换（合并、展开、去重……）。显式记账：前后行数和原因都进流转表。返回 df 本身。"""
        self._add(reason, kind, self.rows, int(len(df)))
        return df

    def merge(
        self,
        df: Any,
        right: Any,
        on: list[str] | tuple[str, ...] | str,
        *,
        right_name: str = "右表",
        relationship: str = "one_to_one",
        how: str = "inner",
        checks: DataChecks | None = None,
        reason: str | None = None,
        kind: str | None = None,
        right_flow: SampleFlow | Mapping[str, Any] | None = None,
    ):
        """受控多表合并：复用 dataprep 唯一性/匹配校验，记录单步样本流转与结构化 merge 血缘。"""
        before = int(len(df))
        if before != self.rows:
            raise EngineError(
                "SAMPLE_FLOW_BROKEN",
                f"样本流转断了：记录里当前是 {self.rows} 行，传入的数据有 {before} 行。合并必须经过 flow.merge，不要在流转之外改行数。",
                field="df",
            )
        clean_right = _clean(right_name, "right_name")
        step_kind = kind if kind is not None else ("sample_filter" if how == "inner" else "variable_construction")
        if step_kind not in KINDS:
            raise EngineError("INVALID_ARGUMENT", f"kind 必须是 {', '.join(KINDS)} 之一。", field="kind")
        right_flow_summary = _extract_right_flow_summary(right_flow, int(len(right))) if right_flow is not None else None
        out, rec = _checked_merge_core(
            df,
            right,
            on,
            relationship=relationship,
            how=how,
            checks=checks,
            left_name=self.name,
            right_name=clean_right,
        )
        lineage = _merge_lineage(rec)
        if right_flow_summary is not None:
            lineage["rightFlow"] = right_flow_summary
        step_reason = reason or f"合并 {self.name} 与 {clean_right}（{relationship}，{how}）：匹配 {rec['matched']}，仅左 {rec['left_only']}，仅右 {rec['right_only']}"
        return self._record_merge_step(out, lineage, step_reason, kind=step_kind)

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"schema": FLOW_SCHEMA, "version": 1, "name": self.name, "startRows": self.start, "finalRows": self.rows, "steps": self.steps}
        if self.source_raw_rows is not None:
            out["sourceRawRows"] = self.source_raw_rows
        if self.key_check:
            out["keyCheck"] = self.key_check
        return out

    def to_dict(self) -> dict[str, Any]:
        return self.as_dict()

    def save(self, path: str | Path = "sample_flow.json") -> Path:
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(self.as_dict(), ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return out


def _check_metrics_field(metrics: Any, step_no: int) -> list[str]:
    if not isinstance(metrics, dict):
        return [f"第 {step_no} 步 metrics 必须是对象"]
    if len(metrics) > _MAX_METRICS_KEYS:
        return [f"第 {step_no} 步 metrics 键数量超过上限 {_MAX_METRICS_KEYS}"]
    errs: list[str] = []
    for k, v in metrics.items():
        if not isinstance(k, str) or not k.strip() or len(k) > _MAX_METRIC_KEY_LEN or _has_ctrl(k) or k.strip() in _FORBIDDEN_METRIC_KEYS:
            errs.append(f"第 {step_no} 步 metrics 含无效键名")
            continue
        if v is None or type(v) is bool:
            continue
        if type(v) is int:
            if not -_MAX_INTEGER <= v <= _MAX_INTEGER:
                errs.append(f"第 {step_no} 步 metrics['{k}'] 整数越界")
        elif type(v) is float:
            if not math.isfinite(v):
                errs.append(f"第 {step_no} 步 metrics['{k}'] 浮点数非有限")
        elif type(v) is str:
            if len(v) > _MAX_METRIC_STR_LEN or _has_ctrl(v):
                errs.append(f"第 {step_no} 步 metrics['{k}'] 字符串超长或含控制字符")
        else:
            errs.append(f"第 {step_no} 步 metrics['{k}'] 必须是扁平标量或短字符串")
    return errs


def _check_right_flow(rf: Any, right_rows: int, step_no: int) -> list[str]:
    if not isinstance(rf, dict):
        return [f"第 {step_no} 步 merge.rightFlow 必须是对象"]
    unknown = set(rf.keys()) - {"startRows", "finalRows", "sourceRawRows"}
    if unknown:
        return [f"第 {step_no} 步 merge.rightFlow 含不支持的字段：{', '.join(sorted(unknown))}"]
    errs: list[str] = []
    if not _is_nonneg_int(rf.get("startRows")) or not _is_nonneg_int(rf.get("finalRows")):
        errs.append(f"第 {step_no} 步 merge.rightFlow 缺少非负整数 startRows/finalRows")
    elif rf["finalRows"] != right_rows:
        errs.append(f"第 {step_no} 步 merge.rightFlow.finalRows（{rf['finalRows']}）与 rightRows（{right_rows}）对不上")
    if "sourceRawRows" in rf and not _is_pos_int(rf["sourceRawRows"]):
        errs.append(f"第 {step_no} 步 merge.rightFlow.sourceRawRows 必须是正安全整数")
    return errs


def _check_merge_lineage(merge: Any, step: dict[str, Any], step_no: int) -> list[str]:
    if not isinstance(merge, dict):
        return [f"第 {step_no} 步 merge 字段必须是对象"]
    errs: list[str] = []
    if not all(_is_nonneg_int(merge.get(k)) for k in ("leftRows", "rightRows", "matched", "leftOnly", "rightOnly")):
        errs.append(f"第 {step_no} 步 merge 缺少非负整数计数")
    if not isinstance(merge.get("rightName"), str) or not merge["rightName"].strip():
        errs.append(f"第 {step_no} 步 merge.rightName 必须是非空字符串")
    on = merge.get("on")
    if not isinstance(on, list) or not on or any(not isinstance(k, str) or not k.strip() for k in on):
        errs.append(f"第 {step_no} 步 merge.on 必须是非空字符串列表")
    how = merge.get("how")
    if how not in MERGE_HOWS:
        errs.append(f"第 {step_no} 步 merge.how 必须是 {', '.join(MERGE_HOWS)} 之一")
    rel = merge.get("relationship")
    if rel not in RELATIONSHIPS:
        errs.append(f"第 {step_no} 步 merge.relationship 必须是 {', '.join(RELATIONSHIPS)} 之一")
    nulls = merge.get("nullKeyRows")
    if nulls is not None and (not isinstance(nulls, dict) or any(not isinstance(k, str) or not _is_nonneg_int(v) for k, v in nulls.items())):
        errs.append(f"第 {step_no} 步 merge.nullKeyRows 必须是非负整数字典")
    if errs:
        return errs
    if "rightFlow" in merge:
        errs.extend(_check_right_flow(merge["rightFlow"], merge["rightRows"], step_no))
    if merge["leftRows"] != step["before"]:
        errs.append(f"第 {step_no} 步 merge.leftRows（{merge['leftRows']}）与 before（{step['before']}）对不上")
    if merge["leftOnly"] > merge["leftRows"]:
        errs.append(f"第 {step_no} 步 merge.leftOnly（{merge['leftOnly']}）不能超过 leftRows（{merge['leftRows']}）")
    if merge["rightOnly"] > merge["rightRows"]:
        errs.append(f"第 {step_no} 步 merge.rightOnly（{merge['rightOnly']}）不能超过 rightRows（{merge['rightRows']}）")
    if rel in ("one_to_one", "many_to_one") and merge["matched"] + merge["leftOnly"] != merge["leftRows"]:
        errs.append(f"第 {step_no} 步 merge 匹配 {merge['matched']} + 仅左 {merge['leftOnly']} 不等于 leftRows {merge['leftRows']}")
    if rel in ("one_to_one", "one_to_many") and merge["matched"] + merge["rightOnly"] != merge["rightRows"]:
        errs.append(f"第 {step_no} 步 merge 匹配 {merge['matched']} + 仅右 {merge['rightOnly']} 不等于 rightRows {merge['rightRows']}")
    left_cov = merge["leftRows"] - merge["leftOnly"]
    right_cov = merge["rightRows"] - merge["rightOnly"]
    if left_cov >= 0 and right_cov >= 0 and not (max(left_cov, right_cov) <= merge["matched"] <= left_cov * right_cov):
        errs.append(f"第 {step_no} 步 merge 匹配行数 {merge['matched']} 超出双边覆盖范围 [{max(left_cov, right_cov)}, {left_cov * right_cov}]")
    expected_after = {
        "inner": merge["matched"],
        "left": merge["matched"] + merge["leftOnly"],
        "right": merge["matched"] + merge["rightOnly"],
        "outer": merge["matched"] + merge["leftOnly"] + merge["rightOnly"],
    }[how]
    if step["after"] != expected_after:
        errs.append(f"第 {step_no} 步 merge（{how}）预期行数 {expected_after} 与 after（{step['after']}）对不上")
    return errs


def check_sample_flow(doc: Any) -> list[str]:
    """校验一份样本流转：衔接、数值、结构与可选多表合并血缘。返回问题列表（空表示通过）。Gateway 用同样的规则在 TypeScript 里再核对一遍。"""
    problems: list[str] = []
    if not isinstance(doc, dict) or doc.get("schema") != FLOW_SCHEMA or doc.get("version") != 1:
        return ["不是样本流转文件（schema 不对）"]
    steps = doc.get("steps")
    if not isinstance(steps, list):
        return ["steps 不是列表"]
    prev = doc.get("startRows")
    if not _is_nonneg_int(prev):
        problems.append("startRows 不是非负整数")
        prev = None
    if "sourceRawRows" in doc and not _is_pos_int(doc["sourceRawRows"]):
        problems.append("sourceRawRows 必须是正安全整数")
    for i, s in enumerate(steps):
        if not isinstance(s, dict) or not _is_nonneg_int(s.get("before")) or not _is_nonneg_int(s.get("after")) or type(s.get("dropped")) is not int:
            problems.append(f"第 {i + 1} 步缺少有效数值字段")
            continue
        if prev is not None and s["before"] != prev:
            problems.append(f"第 {i + 1} 步前的行数 {s['before']} 与上一步之后 {prev} 对不上")
        if s["dropped"] != s["before"] - s["after"]:
            problems.append(f"第 {i + 1} 步 dropped 不等于 before-after")
        if s.get("kind") == "estimation" and s["after"] > s["before"]:
            problems.append(f"第 {i + 1} 步 estimation 后的样本量 {s['after']} 不能超过估计前 {s['before']}")
        if s.get("merge") is not None:
            problems.extend(_check_merge_lineage(s["merge"], s, i + 1))
        if "metrics" in s and s["metrics"] is not None:
            problems.extend(_check_metrics_field(s["metrics"], i + 1))
        prev = s["after"]
    if prev is not None and (not _is_nonneg_int(doc.get("finalRows")) or doc.get("finalRows") != prev):
        problems.append(f"finalRows {doc.get('finalRows')} 与最后一步之后 {prev} 对不上")
    return problems
