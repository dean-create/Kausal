"""实验性行身份与配对核验；只校验结构，不决定研究单位或估计。"""

from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata
from collections.abc import Iterable, Mapping, Set
from numbers import Integral
from typing import TYPE_CHECKING

from .errors import EngineError

if TYPE_CHECKING:
    import pandas as pd

__all__ = ["create_row_identity", "compare_pairings", "match_rows_one_to_one",
           "make_read_identity", "hash_row_identities"]


def _text(value: object, field: str, limit: int = 1024) -> str:
    if (
        not isinstance(value, str) or not value.strip()
        or any(unicodedata.category(char) in {"Cc", "Cs"} for char in value)
        or len(value.encode("utf-8")) > limit
    ):
        raise EngineError(
            "INVALID_ARGUMENT", f"{field} 必须是非空文本，不含控制字符，UTF-8 长度不超过 {limit} 字节。",
            field=field,
        )
    return value


def _frame(frame: pd.DataFrame, field: str, *, allow_empty: bool = False) -> None:
    import pandas as pd

    if not isinstance(frame, pd.DataFrame):
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是 pandas DataFrame。", field=field)
    if isinstance(frame.columns, pd.MultiIndex) or frame.columns.has_duplicates:
        raise EngineError("INVALID_ARGUMENT", f"{field} 不允许多层列名或重复列名。", field=field)
    minimum = 0 if allow_empty else 1
    if not minimum <= len(frame) <= 2**63 - 1:
        raise EngineError("INVALID_ARGUMENT", f"{field} 行数必须在 {minimum} 到 2**63-1 之间。", field=field)


def _columns(value: list[str] | tuple[str, ...], field: str, *, allow_empty: bool = False) -> list[str]:
    if not isinstance(value, (list, tuple)) or (not value and not allow_empty):
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是显式列名 list/tuple。", field=field)
    columns = [_text(item, field, 256) for item in value]
    if len(set(columns)) != len(columns):
        raise EngineError("INVALID_ARGUMENT", f"{field} 不允许重复列名。", field=field)
    return columns


def create_row_identity(frame: pd.DataFrame, source_id: str, sheet: str, *, column: str) -> pd.DataFrame:
    """在刚读取的原表副本上按从零开始的位置建立稳定身份，后续须保留此列。"""
    _frame(frame, "frame")
    source_id = _text(source_id, "source_id")
    sheet = _text(sheet, "sheet")
    column = _text(column, "column", 256)
    if column in frame.columns:
        raise EngineError("INVALID_ARGUMENT", "column 已存在，不能覆盖原列。", field="column")
    # JSON 数组明确来源/工作表边界，避免直接拼接产生歧义；不读取 index 或任何单元格。
    namespace = hashlib.sha256(json.dumps([source_id, sheet], ensure_ascii=False).encode("utf-8")).hexdigest()
    result = frame.copy(deep=True)
    result[column] = [f"row:v1:{namespace}:{position}" for position in range(len(frame))]
    return result


def _identity_values(frame: pd.DataFrame, column: str, field: str) -> tuple[list[str | int], type]:
    values: list[str | int] = []
    kind: type | None = None
    for position, value in enumerate(frame[column]):
        location = f"{field}.{column}[position={position}]"
        if isinstance(value, str):
            checked: str | int = _text(value, location)
            current = str
        elif isinstance(value, Integral) and not isinstance(value, bool):
            checked = int(value)
            if not -(2**63) <= checked <= 2**63 - 1:
                raise EngineError("INVALID_ARGUMENT", "整数身份超出有符号 64 位范围。", field=location)
            current = int
        else:
            raise EngineError(
                "INVALID_ARGUMENT", "身份必须是非空文本或整数；缺失、布尔、浮点、日期及容器不接受，不自动转换。",
                field=location,
            )
        if kind is not None and kind is not current:
            raise EngineError("INVALID_ARGUMENT", "同一身份列不允许混合文本与整数。", field=location)
        kind = current
        values.append(checked)
    # _frame 已拒绝空表。
    assert kind is not None
    return values, kind


def _digest(value: object, field: str) -> str:
    if not isinstance(value, str) or re.fullmatch(r"[0-9a-f]{64}", value) is None:
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是64位小写SHA-256。", field=field)
    return value


def _canonical_json(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def _framed(value: bytes) -> bytes:
    return len(value).to_bytes(8, "big") + value


def _read_spec_bytes(spec: object) -> bytes:
    def check(value, active):
        kind = type(value)
        if value is None or kind in (bool, int):
            return
        if kind is str:
            value.encode("utf-8")
            return
        if kind is float:
            if not math.isfinite(value):
                raise ValueError("nonfinite")
            return
        if kind not in (dict, list) or id(value) in active:
            raise ValueError("non-JSON or cyclic")
        active.add(id(value))
        try:
            if kind is dict:
                for key, item in value.items():
                    if type(key) is not str:
                        raise ValueError("non-string key")
                    key.encode("utf-8")
                    check(item, active)
            else:
                for item in value:
                    check(item, active)
        finally:
            active.remove(id(value))
    try:
        if type(spec) is not dict or not spec:
            raise ValueError("nonempty JSON object required")
        check(spec, set())
        encoded = _canonical_json(spec)
        if len(encoded) > 64 * 1024:
            raise ValueError("readSpec exceeds 64KiB")
        return encoded
    except (TypeError, ValueError, UnicodeEncodeError, RecursionError, OverflowError) as error:
        raise EngineError("INVALID_ARGUMENT", "effective_read_spec必须是最多64KiB的非空原生UTF-8 JSON对象；不能循环、隐式转换或含非有限数。", field="effective_read_spec") from error


def make_read_identity(content_sha256: str, effective_read_spec: dict, source_positions: Iterable[int]) -> dict:
    """按声明内容/读法与原1-based源坐标发ID，不证明坐标、读法完整或来源真实。"""
    content_sha256 = _digest(content_sha256, "content_sha256")
    spec = _read_spec_bytes(effective_read_spec)
    if isinstance(source_positions, (str, bytes, bytearray, Mapping, Set)):
        raise EngineError("INVALID_ARGUMENT", "source_positions必须是有序Iterable，不能是文本、set或dict。", field="source_positions")
    try:
        positions = tuple(source_positions)
    except (TypeError, ValueError, RecursionError) as error:
        raise EngineError("INVALID_ARGUMENT", "source_positions必须是有序整数Iterable。", field="source_positions") from error
    checked = []
    for index, position in enumerate(positions):
        if not isinstance(position, Integral) or isinstance(position, bool) or not 1 <= position <= 2**63 - 1:
            raise EngineError("INVALID_ARGUMENT", "源坐标必须是1-based正signed64整数，不转换bool/float/string。", field=f"source_positions[position={index}]")
        checked.append(int(position))
    if len(set(checked)) != len(checked):
        raise EngineError("INVALID_ARGUMENT", "源坐标必须唯一，不能重编号或去重。", field="source_positions")
    read_sha256 = hashlib.sha256(b"KillStata.read-spec.v1\x00" + _framed(spec)).hexdigest()
    namespace = hashlib.sha256(b"KillStata.read-namespace.v1\x00" + bytes.fromhex(content_sha256) + bytes.fromhex(read_sha256)).hexdigest()
    return {"namespace": namespace, "read_sha256": read_sha256,
            "row_ids": [f"row:v2:{namespace}:{position}" for position in checked]}


def hash_row_identities(frame: pd.DataFrame, *, components: list | tuple) -> dict:
    """只摘要显式声明的身份列；忽略index/attrs/非身份值，不授matched或来源认证。"""
    _frame(frame, "frame", allow_empty=True)
    if not isinstance(components, (list, tuple)) or not components:
        raise EngineError("INVALID_ARGUMENT", "components必须是有序非空list/tuple。", field="components")
    declarations = []
    values = []
    for index, component in enumerate(components):
        field = f"components[{index}]"
        if not isinstance(component, (list, tuple)) or len(component) != 3:
            raise EngineError("INVALID_ARGUMENT", "component必须完整声明(column,source_ref,namespace)。", field=field)
        column = _text(component[0], field + ".column", 256)
        source_ref = _text(component[1], field + ".source_ref")
        namespace = _digest(component[2], field + ".namespace")
        if column in [entry["column"] for entry in declarations]:
            raise EngineError("INVALID_ARGUMENT", "components列名不能重复。", field="components")
        if column not in frame.columns:
            raise EngineError("DATA_COLUMN_MISSING", "frame缺少声明的身份列。", field=f"frame.{column}")
        declarations.append({"column": column, "source_ref": source_ref, "namespace": namespace})
        values.append(_identity_values(frame, column, "frame")[0] if len(frame) else [])
    rows = [_canonical_json([["s", value] if isinstance(value, str) else ["i", str(value)] for value in row])
            for row in zip(*values)]
    if len(set(rows)) != len(rows):
        raise EngineError("INVALID_ARGUMENT", "复合身份重复，不能用set去重或缩减物理样本。", field="components")
    header = _canonical_json({"schema": "killstata_row_fingerprint", "version": 1,
                              "components": declarations, "physical_count": len(frame)})
    ordered = hashlib.sha256(b"KillStata.rows.ordered.v1\x00" + _framed(header))
    unordered = hashlib.sha256(b"KillStata.rows.set.v1\x00" + _framed(header))
    for row in rows:
        ordered.update(_framed(row))
    for row in sorted(rows):
        unordered.update(_framed(row))
    return {"version": 1, "physical_count": len(frame), "ordered_hash": ordered.hexdigest(), "set_hash": unordered.hexdigest()}


def compare_pairings(
    left: pd.DataFrame,
    right: pd.DataFrame,
    *,
    unit_columns: list[str] | tuple[str, ...],
    partner_columns: list[str] | tuple[str, ...],
    outcome_columns: list[str] | tuple[str, ...],
) -> dict[str, dict[str, int]]:
    """按显式单位复合键一对一外对齐，任一伙伴分量改变即计一个变化单位。

    结果列只声明排除，不读其值；伙伴可重复，单位必须唯一且两侧集合完全一致。
    """
    import pandas as pd

    _frame(left, "left")
    _frame(right, "right")
    units = _columns(unit_columns, "unit_columns")
    partners = _columns(partner_columns, "partner_columns")
    outcomes = _columns(outcome_columns, "outcome_columns", allow_empty=True)
    if set(units + partners) & set(outcomes):
        raise EngineError(
            "INVALID_ARGUMENT", "单位/伙伴身份列不能与结果列重叠。", field="outcome_columns",
        )
    for side, frame in (("left", left), ("right", right)):
        for column in units + partners + outcomes:
            if column not in frame.columns:
                raise EngineError("DATA_COLUMN_MISSING", f"{side} 缺少声明的列。", field=f"{side}.{column}")

    # 仅复制身份值，使用内部列名与新位置索引，不受原 index 或业务列名冲突影响。
    data: dict[str, dict[str, pd.Series]] = {"left": {}, "right": {}}
    for role, columns in (("unit", units), ("partner", partners)):
        for index, column in enumerate(columns):
            left_values, left_kind = _identity_values(left, column, "left")
            right_values, right_kind = _identity_values(right, column, "right")
            if left_kind is not right_kind:
                raise EngineError("INVALID_ARGUMENT", "两侧对应身份列类型不同，不自动转换。", field=column)
            name = f"{role}_{index}"
            # object 保留整数精度；外连接存在未匹配行时也不能先转成 float。
            data["left"][name] = pd.Series(left_values, dtype=object)
            data["right"][name] = pd.Series(right_values, dtype=object)
    keys = [f"unit_{index}" for index in range(len(units))]
    frames = {side: pd.DataFrame(values) for side, values in data.items()}
    for side, frame in frames.items():
        if frame.duplicated(subset=keys).any():
            raise EngineError("INVALID_ARGUMENT", f"{side} 单位身份不唯一，不能去重或扩张配对。", field=f"{side}.unit_columns")
    aligned = frames["left"].merge(
        frames["right"], on=keys, how="outer", validate="one_to_one",
        indicator=True, suffixes=("_left", "_right"), sort=False,
    )
    left_only = int((aligned["_merge"] == "left_only").sum())
    right_only = int((aligned["_merge"] == "right_only").sum())
    matched = int((aligned["_merge"] == "both").sum())
    counts = {
        "leftUnits": len(left), "rightUnits": len(right), "matchedUnits": matched,
        "leftOnlyUnits": left_only, "rightOnlyUnits": right_only,
    }
    if left_only or right_only or len(aligned) != len(left) or len(aligned) != len(right):
        raise EngineError(
            "INVALID_ARGUMENT", "两侧单位集合不一致；不丢行、填补或返回部分比较。",
            field="unit_columns", details={"counts": counts},
        )
    changed = pd.Series(False, index=aligned.index)
    for index in range(len(partners)):
        changed |= aligned[f"partner_{index}_left"].ne(aligned[f"partner_{index}_right"])
    counts["changedPairings"] = int(changed.sum())
    counts["unchangedPairings"] = matched - counts["changedPairings"]
    return {"counts": counts}


def match_rows_one_to_one(
    left: pd.DataFrame,
    right: pd.DataFrame,
    *,
    key_columns: list[str] | tuple[str, ...],
    left_identity_columns: list[str] | tuple[str, ...],
    right_identity_columns: list[str] | tuple[str, ...],
) -> pd.DataFrame:
    """严格一对一组合：显式键集合完全一致，每侧源行身份唯一，保留两侧原列。

    源行身份应在原表刚读取时用 create_row_identity 建立并保留；不在这里重编号。
    不认证调用方声称的来源，不决定样本或允许未匹配行被删除。
    """
    import pandas as pd

    # 复用已有身份类型、重复键及外对齐集合校验，不另写匹配比较算法。
    compare_pairings(left, right, unit_columns=key_columns, partner_columns=key_columns, outcome_columns=[])
    for side, frame, declared in (
        ("left", left, left_identity_columns), ("right", right, right_identity_columns),
    ):
        field = f"{side}_identity_columns"
        columns = _columns(declared, field)
        values = {}
        for index, column in enumerate(columns):
            if column not in frame.columns:
                raise EngineError("DATA_COLUMN_MISSING", f"{side} 缺少声明的源行身份列。", field=f"{side}.{column}")
            identities, _ = _identity_values(frame, column, side)
            values[index] = pd.Series(identities, dtype=object)
        if pd.DataFrame(values).duplicated().any():
            raise EngineError("INVALID_ARGUMENT", f"{side} 源行身份碰撞；不能重编号、去重或缩减样本。", field=field)
    try:
        result = left.reset_index(drop=True).merge(
            right.reset_index(drop=True), on=list(key_columns), how="outer", validate="one_to_one",
            sort=False, suffixes=("_left", "_right"))
    except (pd.errors.MergeError, ValueError) as error:
        raise EngineError("INVALID_ARGUMENT", "合并列冲突或不能严格一对一组合。", field="key_columns") from error
    if result.columns.has_duplicates or len(result) != len(left) or len(result) != len(right):
        raise EngineError("INVALID_ARGUMENT", "合并改变行数或产生重复列名，拒绝返回部分结果。", field="key_columns")
    return result
