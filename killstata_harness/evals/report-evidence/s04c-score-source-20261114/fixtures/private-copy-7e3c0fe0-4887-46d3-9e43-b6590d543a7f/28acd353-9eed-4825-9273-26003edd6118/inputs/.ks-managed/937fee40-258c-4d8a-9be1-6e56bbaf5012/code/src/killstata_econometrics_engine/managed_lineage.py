"""实验性 nullable 来源编码；名称仅表示用途，不认证来源、managed 或 matched。"""

from __future__ import annotations

import hashlib
import re
from typing import TYPE_CHECKING

from .errors import EngineError
from .research_identity import _canonical_json, _digest, _frame, _framed, _text

if TYPE_CHECKING:
    import pandas as pd

__all__ = ["fingerprint_lineage"]


def fingerprint_lineage(frame: pd.DataFrame, *, components: list | tuple) -> dict:
    """摘要全部声明来源的原 ID/显式缺席，不读 index、attrs 或非身份值。

    只接受 reader 的 row:v2 语法及 None/pd.NA，不证明 ID 真由 reader 发出。
    row_ids 是跨子样本稳定的 tuple key；完整原 ID 映射仍须保留在 frame/回执。
    """
    import pandas as pd

    _frame(frame, "frame", allow_empty=True)
    if not isinstance(components, (list, tuple)) or not components:
        raise EngineError("INVALID_ARGUMENT", "components必须是有序非空list/tuple。", field="components")
    declarations = []
    columns = []
    missing_counts = []
    absent = _framed(b"n")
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
        encoded = []
        missing = 0
        for position, value in enumerate(frame[column]):
            if value is None or value is pd.NA:
                encoded.append(absent)
                missing += 1
                continue
            location = f"frame.{column}[position={position}]"
            value = _text(value, location)
            match = re.fullmatch(r"row:v2:([0-9a-f]{64}):([1-9][0-9]{0,18})", value)
            if (match is None or match[1] != namespace
                    or (len(match[2]) == 19 and match[2] > "9223372036854775807")):
                raise EngineError("INVALID_ARGUMENT", "身份必须是namespace一致的原row:v2正signed64坐标，不转换或重编号。", field=location)
            encoded.append(_framed(b"s" + _framed(value.encode("utf-8"))))
        columns.append(encoded)
        missing_counts.append(missing)
    rows = []
    for position, cells in enumerate(zip(*columns)):
        if all(cell == absent for cell in cells):
            raise EngineError("INVALID_ARGUMENT", "每行至少须存在一个来源，不能全为缺席。", field=f"frame[position={position}]")
        rows.append(b"".join(cells))
    if len(set(rows)) != len(rows):
        raise EngineError("INVALID_ARGUMENT", "复合来源身份重复，不能去重或缩减物理样本。", field="components")
    identity = {"schema": "killstata_lineage_fingerprint", "version": 1, "components": declarations}
    header = _framed(_canonical_json({**identity, "physical_count": len(frame)}))
    ordered = hashlib.sha256(b"KillStata.lineage.ordered.v1\x00" + header)
    unordered = hashlib.sha256(b"KillStata.lineage.set.v1\x00" + header)
    for row in rows:
        ordered.update(_framed(row))
    for row in sorted(rows):
        unordered.update(_framed(row))
    key_header = _framed(_canonical_json(identity))
    keys = ["lineage:v1:" + hashlib.sha256(b"KillStata.lineage.row.v1\x00" + key_header + _framed(row)).hexdigest()
            for row in rows]
    return {**identity, "physical_count": len(frame), "missing_counts": missing_counts,
            "ordered_hash": ordered.hexdigest(), "set_hash": unordered.hexdigest(), "row_ids": keys}
