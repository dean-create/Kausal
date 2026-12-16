"""研究决定账本与样本流转：把“怎么筛样本、怎么构造变量、怎么处理缺失”这类隐形决定记成结构化文件。

- record_decision：把一条研究决定追加到 ledger/decisions.jsonl（当前目录下；产品里就是输出目录）。
  Gateway 收集它，并自行判定“谁做的决定”：模型在这里写的 decided_by 不算数，只有 user_quote
  （用户原话）经 Gateway 核对确为用户所说时才记为“用户决定”，否则一律记为“模型默认”。
- SampleFlow：样本流转表。每一步记录前后行数与原因，保存成 sample_flow.json（不含时间戳，复现时逐字节一致）。
  交付估计结果时后端要求带这份文件，并核对它前后衔接、最终样本不少于模型实际使用的样本。

原则：只记录事实与理由，不替用户判断哪种处理更合适。
"""
from __future__ import annotations

import json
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

KINDS = ("sample_filter", "variable_construction", "missing_handling", "outliers", "treatment_definition", "main_spec", "inference", "other")
LEDGER_FILE = Path("ledger") / "decisions.jsonl"
FLOW_SCHEMA = "sample_flow"
MAX_TEXT = 600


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

    def note(self, df: Any, reason: str, *, kind: str = "variable_construction"):
        """记录不改变行数的决定（构造变量、转换单位、缩尾……）。返回 df 本身。"""
        n = int(len(df))
        if n != self.rows:
            raise EngineError("SAMPLE_FLOW_BROKEN", f"样本流转断了：记录里当前是 {self.rows} 行，传入的数据有 {n} 行。", field="df")
        self._add(reason, kind, n, n)
        return df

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
        step_reason = reason or f"合并 {self.name} 与 {clean_right}（{relationship}，{how}）：匹配 {rec['matched']}，仅左 {rec['left_only']}，仅右 {rec['right_only']}"
        return self._record_merge_step(out, _merge_lineage(rec), step_reason, kind=step_kind)

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"schema": FLOW_SCHEMA, "version": 1, "name": self.name, "startRows": self.start, "finalRows": self.rows, "steps": self.steps}
        if self.key_check:
            out["keyCheck"] = self.key_check
        return out

    def save(self, path: str | Path = "sample_flow.json") -> Path:
        out = Path(path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(self.as_dict(), ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return out


def _is_nonneg_int(v: Any) -> bool:
    return type(v) is int and v >= 0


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
    for i, s in enumerate(steps):
        if not isinstance(s, dict) or not _is_nonneg_int(s.get("before")) or not _is_nonneg_int(s.get("after")) or type(s.get("dropped")) is not int:
            problems.append(f"第 {i + 1} 步缺少有效数值字段")
            continue
        if prev is not None and s["before"] != prev:
            problems.append(f"第 {i + 1} 步前的行数 {s['before']} 与上一步之后 {prev} 对不上")
        if s["dropped"] != s["before"] - s["after"]:
            problems.append(f"第 {i + 1} 步 dropped 不等于 before-after")
        if s.get("merge") is not None:
            problems.extend(_check_merge_lineage(s["merge"], s, i + 1))
        prev = s["after"]
    if prev is not None and (not _is_nonneg_int(doc.get("finalRows")) or doc.get("finalRows") != prev):
        problems.append(f"finalRows {doc.get('finalRows')} 与最后一步之后 {prev} 对不上")
    return problems
