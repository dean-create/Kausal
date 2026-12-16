"""数据构造与清洗的证据：合并校验、变量校验、日期（报告期）构成，结果写成 data_checks.json 随交付带上。

原则
- 只检查、记录、在违反声明时报错；不替用户决定怎么处理（去重、取均值、删样本都要用户或约定决定）。
- 不含时间戳，重跑逐字节一致。
- 检查结果在 DataChecks 对象里累积，最后 save() 写成 data_checks.json；Gateway 校验它的结构并显示在交付卡上。

    checks = DataChecks()
    merged = checked_merge(firms, industry, on=["Stkcd", "year"], relationship="one_to_one", checks=checks, flow=flow,
                           left_name="财务表", right_name="行业表")
    checks.variable(merged, "assets", unit="元", min=0)
    checks.period_mix(raw, "Accper")
    checks.save()
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

from .errors import EngineError

SCHEMA = "data_checks"
RELATIONSHIPS = ("one_to_one", "many_to_one", "one_to_many", "many_to_many")
MERGE_HOWS = ("inner", "left", "right", "outer")
MAX_EXAMPLES = 5


def _keys(df: Any, on: list[str], name: str) -> None:
    missing = [k for k in on if k not in df.columns]
    if missing:
        raise EngineError("DATA_COLUMN_MISSING", f"{name} 里没有键列：{'、'.join(missing)}。现有列：{'、'.join(map(str, list(df.columns)[:30]))}", field="on")


def _examples(df: Any, on: list[str]) -> list[list[str]]:
    return [[str(v) for v in row] for row in df[on].drop_duplicates().head(MAX_EXAMPLES).itertuples(index=False, name=None)]


class DataChecks:
    def __init__(self, root: str | Path | None = None):
        self.root = Path(root or ".")
        self.merges: list[dict[str, Any]] = []
        self.variables: list[dict[str, Any]] = []
        self.periods: list[dict[str, Any]] = []

    # ---- 变量校验：单位、取值范围、允许的取值。只报告违反了多少，不改数据 ----
    def variable(self, df: Any, col: str, *, unit: str | None = None, min: float | None = None, max: float | None = None, allowed: list[Any] | None = None, note: str | None = None) -> dict[str, Any]:
        if col not in df.columns:
            raise EngineError("DATA_COLUMN_MISSING", f"变量校验：没有列 {col}。现有列：{'、'.join(map(str, list(df.columns)[:30]))}", field="col")
        s = df[col]; n = int(len(s)); miss = int(s.isna().sum())
        rec: dict[str, Any] = {"column": col, "rows": n, "missing": miss}
        if unit:
            rec["unit"] = unit
        if note:
            rec["note"] = note[:300]
        num = s.dropna()
        try:
            import pandas as pd
            nums = pd.to_numeric(num, errors="coerce")
            if len(nums) and nums.notna().all():
                rec["observed_min"], rec["observed_max"] = float(nums.min()), float(nums.max())
                # 量级跳变：相邻两个 10 的幂次之间的中位数比，帮助发现“万元/元”混用这类单位问题
                pos = nums[nums > 0]
                if len(pos) >= 20:
                    mags = pos.map(lambda v: int(math.floor(math.log10(v)))).value_counts().sort_index()
                    rec["magnitude_spread"] = int(mags.index.max() - mags.index.min())
                    rec["magnitude_counts"] = {str(int(k)): int(v) for k, v in mags.items()}
                if min is not None:
                    rec["below_min"] = int((nums < min).sum())
                if max is not None:
                    rec["above_max"] = int((nums > max).sum())
        except Exception:  # noqa: BLE001  变量校验不能因为类型怪异而中断研究，如实记为无法数值化
            rec["numeric"] = False
        if allowed is not None:
            bad = s.dropna()[~s.dropna().isin(allowed)]
            rec["not_allowed"] = int(len(bad))
            rec["not_allowed_examples"] = [str(v) for v in bad.drop_duplicates().head(MAX_EXAMPLES)]
        self.variables.append(rec)
        return rec

    # ---- 日期（报告期）构成：半年报、季报混入年报这类问题 ----
    def period_mix(self, df: Any, col: str, *, note: str | None = None) -> dict[str, Any]:
        if col not in df.columns:
            raise EngineError("DATA_COLUMN_MISSING", f"报告期检查：没有列 {col}。", field="col")
        import pandas as pd
        d = pd.to_datetime(df[col], errors="coerce")
        bad = int(d.isna().sum() - df[col].isna().sum())
        by = d.dt.strftime("%m-%d").value_counts().sort_index()
        rec = {"column": col, "rows": int(len(df)), "unparsed_dates": bad, "month_day_counts": {str(k): int(v) for k, v in by.items()}}
        if note:
            rec["note"] = note[:300]
        self.periods.append(rec)
        return rec

    def checked_merge(
        self,
        left: Any,
        right: Any,
        on: list[str],
        *,
        relationship: str = "one_to_one",
        how: str = "inner",
        flow: Any = None,
        left_name: str = "左表",
        right_name: str = "右表",
        reason: str | None = None,
    ):
        """便捷实例方法：调用模块级 checked_merge 并自动将合并检查记录到当前 DataChecks。"""
        return checked_merge(
            left,
            right,
            on,
            relationship=relationship,
            how=how,
            checks=self,
            flow=flow,
            left_name=left_name,
            right_name=right_name,
            reason=reason,
        )

    def as_dict(self) -> dict[str, Any]:
        return {"schema": SCHEMA, "version": 1, "merges": self.merges, "variables": self.variables, "periods": self.periods}

    def save(self, path: str | Path = "data_checks.json") -> Path:
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(self.as_dict(), ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return out


def _merge_lineage(rec: dict[str, Any]) -> dict[str, Any]:
    """将 _checked_merge_core 记录转换为 SampleFlowMergeLineage 结构。"""
    return {
        "rightName": str(rec["right"]),
        "on": list(rec["on"]),
        "how": str(rec["how"]),
        "relationship": str(rec["relationship"]),
        "leftRows": int(rec["left_rows"]),
        "rightRows": int(rec["right_rows"]),
        "matched": int(rec["matched"]),
        "leftOnly": int(rec["left_only"]),
        "rightOnly": int(rec["right_only"]),
        "nullKeyRows": {str(k): int(v) for k, v in (rec.get("null_key_rows") or {}).items()},
    }


def _checked_merge_core(
    left: Any,
    right: Any,
    on: list[str] | tuple[str, ...] | str,
    *,
    relationship: str = "one_to_one",
    how: str = "inner",
    checks: DataChecks | None = None,
    left_name: str = "左表",
    right_name: str = "右表",
) -> tuple[Any, dict[str, Any]]:
    """合并单一事实源：校验键列与声明关系、计算匹配/空键统计、可选记录 DataChecks，不触碰 SampleFlow。"""
    if relationship not in RELATIONSHIPS:
        raise EngineError("INVALID_ARGUMENT", f"relationship 必须是 {', '.join(RELATIONSHIPS)} 之一。", field="relationship")
    if how not in MERGE_HOWS:
        raise EngineError("INVALID_ARGUMENT", "how 必须是 inner / left / right / outer。", field="how")
    keys = [on] if isinstance(on, str) else list(on)
    if not keys or any(not isinstance(k, str) or not k.strip() for k in keys) or len(set(keys)) != len(keys):
        raise EngineError("INVALID_ARGUMENT", "on 必须是非空且无重复的字符串键列列表。", field="on")
    if not isinstance(left_name, str) or not left_name.strip():
        raise EngineError("INVALID_ARGUMENT", "left_name 不能为空。", field="left_name")
    if not isinstance(right_name, str) or not right_name.strip():
        raise EngineError("INVALID_ARGUMENT", "right_name 不能为空。", field="right_name")
    _keys(left, keys, left_name); _keys(right, keys, right_name)
    for side, df, must_unique in ((left_name, left, relationship in ("one_to_one", "one_to_many")), (right_name, right, relationship in ("one_to_one", "many_to_one"))):
        if not must_unique:
            continue
        dup = df[df.duplicated(keys, keep=False)]
        if len(dup):
            raise EngineError("DATA_PANEL_KEY_NOT_UNIQUE",
                              f"{side} 的键 {keys} 不唯一：{len(dup)} 行涉及 {dup[keys].drop_duplicates().shape[0]} 个重复键，例如 {_examples(dup, keys)}。"
                              f"声明的关系是 {relationship}。不要自己去重或取均值：先弄清重复的原因（完全相同的重复行？同一键对应不同取值？）并让用户决定。",
                              field="on", details={"table": side, "duplicate_rows": int(len(dup)), "examples": _examples(dup, keys)})
    nulls = {side: int(df[keys].isna().any(axis=1).sum()) for side, df in ((left_name, left), (right_name, right))}
    existing_cols = set(left.columns) | set(right.columns)
    ind_col = "__kausal_merge__"
    while ind_col in existing_cols:
        ind_col += "_"
    m = left.merge(right, on=keys, how="outer", indicator=ind_col, suffixes=("", "_right"))
    cnt = m[ind_col].value_counts()
    both, lo, ro = int(cnt.get("both", 0)), int(cnt.get("left_only", 0)), int(cnt.get("right_only", 0))
    out = m[{"inner": m[ind_col] == "both", "left": m[ind_col].isin(["both", "left_only"]), "right": m[ind_col].isin(["both", "right_only"]), "outer": m[ind_col].notna()}[how]].drop(columns=ind_col).reset_index(drop=True)
    rec = {"left": left_name, "right": right_name, "on": keys, "relationship": relationship, "how": how, "left_rows": int(len(left)), "right_rows": int(len(right)),
           "matched": both, "left_only": lo, "right_only": ro, "result_rows": int(len(out)), "null_key_rows": nulls,
           "left_only_examples": _examples(m[m[ind_col] == "left_only"], keys), "right_only_examples": _examples(m[m[ind_col] == "right_only"], keys)}
    if checks is not None:
        checks.merges.append(rec)
    return out, rec


def checked_merge(left: Any, right: Any, on: list[str] | tuple[str, ...] | str, *, relationship: str = "one_to_one", how: str = "inner", checks: DataChecks | None = None,
                  flow: Any = None, left_name: str = "左表", right_name: str = "右表", reason: str | None = None):
    """带校验的合并：先按声明的关系检查键是否唯一（违反就报错并给出例子，不悄悄去重），再合并并报告匹配情况。

    relationship：one_to_one / many_to_one（左多右一）/ one_to_many / many_to_many（需要用户明确认可，不推荐）。
    how：inner / left / right / outer。flow：传入 SampleFlow 时，合并后的行数变化与结构化合并血缘记入样本流转。
    """
    if flow is not None and hasattr(flow, "rows") and int(len(left)) != int(flow.rows):
        raise EngineError(
            "SAMPLE_FLOW_BROKEN",
            f"样本流转断了：记录里当前是 {flow.rows} 行，传入的左表有 {int(len(left))} 行。合并必须衔接当前样本流转，不要在流转之外改行数。",
            field="left",
        )
    out, rec = _checked_merge_core(
        left,
        right,
        on,
        relationship=relationship,
        how=how,
        checks=checks,
        left_name=left_name,
        right_name=right_name,
    )
    if flow is not None:
        step_reason = reason or f"合并 {left_name} 与 {right_name}（{relationship}，{how}）：匹配 {rec['matched']}，仅左 {rec['left_only']}，仅右 {rec['right_only']}"
        step_kind = "sample_filter" if how == "inner" else "variable_construction"
        lineage = _merge_lineage(rec)
        if hasattr(flow, "_record_merge_step"):
            flow._record_merge_step(out, lineage, step_reason, kind=step_kind)
        else:
            flow.rebase(out, step_reason, kind=step_kind)
    return out


def check_data_checks(doc: Any) -> list[str]:
    """校验 data_checks.json 的结构与自洽性。返回问题列表（空表示通过）。"""
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA or doc.get("version") != 1:
        return ["不是数据校验文件（schema 不对）"]
    out: list[str] = []
    for i, m in enumerate(doc.get("merges") or []):
        if not isinstance(m, dict) or not all(isinstance(m.get(k), int) for k in ("matched", "left_only", "right_only", "left_rows", "right_rows", "result_rows")):
            out.append(f"第 {i + 1} 条合并记录缺少数值字段"); continue
        if m["matched"] + m["left_only"] > m["left_rows"] * max(1, m["right_rows"]) and m["relationship"] == "many_to_many":
            continue
        if m["relationship"] in ("one_to_one", "many_to_one") and m["matched"] + m["left_only"] != m["left_rows"]:
            out.append(f"第 {i + 1} 条合并：匹配 {m['matched']} + 仅左 {m['left_only']} 不等于左表行数 {m['left_rows']}")
    if not isinstance(doc.get("variables") or [], list) or not isinstance(doc.get("periods") or [], list):
        out.append("variables 或 periods 不是列表")
    return out
