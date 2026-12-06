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

from .dataprep import DataChecks as DataChecks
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

    def _add(self, reason: str, kind: str, before: int, after: int, impact_note: str | None = None) -> None:
        if kind not in KINDS:
            raise EngineError("INVALID_ARGUMENT", f"kind 必须是 {', '.join(KINDS)} 之一。", field="kind")
        step = {"reason": _clean(reason, "reason"), "kind": kind, "before": int(before), "after": int(after), "dropped": int(before) - int(after)}
        self.steps.append(step)
        record_decision(kind, step["reason"], f"样本流转：{self.name}", impact=f"{before} → {after} 行" + (f"（{impact_note}）" if impact_note else ""), root=self.root)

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


def check_sample_flow(doc: Any) -> list[str]:
    """校验一份样本流转：衔接、数值、结构。返回问题列表（空表示通过）。Gateway 用同样的规则在 TypeScript 里再核对一遍。"""
    problems: list[str] = []
    if not isinstance(doc, dict) or doc.get("schema") != FLOW_SCHEMA or doc.get("version") != 1:
        return ["不是样本流转文件（schema 不对）"]
    steps = doc.get("steps")
    if not isinstance(steps, list):
        return ["steps 不是列表"]
    prev = doc.get("startRows")
    if not isinstance(prev, int) or prev < 0:
        problems.append("startRows 不是非负整数")
        prev = None
    for i, s in enumerate(steps):
        if not isinstance(s, dict) or not all(isinstance(s.get(k), int) for k in ("before", "after", "dropped")):
            problems.append(f"第 {i + 1} 步缺少数值字段")
            continue
        if prev is not None and s["before"] != prev:
            problems.append(f"第 {i + 1} 步前的行数 {s['before']} 与上一步之后 {prev} 对不上")
        if s["dropped"] != s["before"] - s["after"]:
            problems.append(f"第 {i + 1} 步 dropped 不等于 before-after")
        prev = s["after"]
    if prev is not None and doc.get("finalRows") != prev:
        problems.append(f"finalRows {doc.get('finalRows')} 与最后一步之后 {prev} 对不上")
    return problems
