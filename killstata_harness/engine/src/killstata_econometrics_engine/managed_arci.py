"""受信AR-F数组边界的机械观测；不认证原读取来源、包、批准或研究完成。"""
from __future__ import annotations

from copy import deepcopy
import hashlib
from typing import Any

from .ar_f import ar_f_confidence_set
from .ar_f_result import validate_ar_f_result
from .errors import EngineError
from .managed_lineage import fingerprint_lineage
from .research_identity import _canonical_json, _frame, _framed, _text

__all__ = ["fit_managed_ar_f"]
_ROLES = ("dependent", "endogenous", "instrument", "control")


def _invalid(field: str) -> None:
    raise EngineError("INVALID_ARGUMENT", "AR-F受信数组桥需要普通DataFrame、四个不同角色列和完整来源声明。", field=field)


def _changed() -> None:
    raise EngineError("METHOD_EXECUTION_FAILED", "AR-F计算期间数组、行身份或观测不一致，未返回受信计算事实。", field="data")


def fit_managed_ar_f(data: Any, *, roles: dict, components: list | tuple, alpha=.05) -> tuple[dict, dict]:
    """固定Core只处理本次复制的全行四向量，不加载包或采用自报used_rows。

    input/expected/actual仅表示此数组桥使用相同全行；声明的row:v2是否来自
    原reader仍须Gateway与原读取/预处理回执核对，不在此签发known或completed。
    """
    import numpy as np
    import pandas as pd

    if type(data) is not pd.DataFrame:
        _invalid("data")
    _frame(data, "data")
    if type(roles) is not dict or set(roles) != set(_ROLES):
        _invalid("roles")
    selected = {key: _text(roles[key], "roles." + key, 256) for key in _ROLES}
    columns = list(selected.values())
    if len(set(columns)) != 4:
        _invalid("roles")
    input_summary = fingerprint_lineage(data, components=components)
    declarations = [(item["column"], item["source_ref"], item["namespace"]) for item in input_summary["components"]]
    source_columns = [item[0] for item in declarations]
    if set(columns) & set(source_columns):
        _invalid("roles")
    for column in columns:
        if column not in data.columns:
            raise EngineError("DATA_COLUMN_MISSING", "data缺少AR-F角色列。", field="data." + column)
    count = len(data)
    snapshot = {column: data[column].to_numpy(copy=True) for column in columns + source_columns}
    private_sources = pd.DataFrame({column: pd.Series(snapshot[column].copy(), dtype=object) for column in source_columns})
    if fingerprint_lineage(private_sources, components=declarations) != input_summary:
        _changed()
    mapping = [[None if value is None or value is pd.NA else value for value in row]
               for row in private_sources.itertuples(index=False, name=None)]
    vectors = [snapshot[column].copy() for column in columns]
    # 原整数先到Core，不能先转float64而掩盖有损转换；缺失/type/alpha也由Core拒绝。
    result = ar_f_confidence_set(*vectors, alpha=alpha)
    validate_ar_f_result(result)
    if result["nobs"] != count:
        _changed()

    def same_values(actual, expected):
        if actual.dtype != expected.dtype or actual.shape != expected.shape:
            return False
        for left, right in zip(actual, expected):
            if type(left) is not type(right):
                return False
            if left is None or left is pd.NA:
                if left is not right:
                    return False
            elif left != right or isinstance(left, (float, np.floating)) and np.signbit(left) != np.signbit(right):
                return False
        return True

    try:
        _frame(data, "data")
        if (len(data) != count or roles != selected
                or tuple(tuple(item) for item in components) != tuple(declarations)
                or fingerprint_lineage(data, components=declarations) != input_summary):
            _changed()
        for column, expected in snapshot.items():
            if column not in data.columns or not same_values(data[column].to_numpy(copy=False), expected):
                _changed()
        if any(not same_values(value, snapshot[column]) for value, column in zip(vectors, columns)):
            _changed()
    except (EngineError, KeyError, TypeError, ValueError):
        _changed()
    matrix = np.column_stack(vectors).astype("<f8")
    header = {"roles": selected, "rows": count, "columns": columns, "dtype": "float64-le"}
    matrix_sha256 = hashlib.sha256(b"KillStata.ar-f-matrix.v1\0" + _framed(_canonical_json(header))
                                   + matrix.tobytes(order="C")).hexdigest()
    observations = {"schema": "killstata_managed_ar_f_observations", "version": 1,
                    "entrypoint": "fit_managed_ar_f", "roles": selected,
                    "parameters": {"alpha": .05, "intercept": True, "homoskedastic": True, "missing": "error"},
                    "input": deepcopy(input_summary), "expected": deepcopy(input_summary), "actual": deepcopy(input_summary),
                    "input_mapping": deepcopy(mapping), "used_mapping": deepcopy(mapping), "used_positions": list(range(count)),
                    "dropped_positions": [], "physical_count": count, "matrix_sha256": matrix_sha256,
                    "result": deepcopy(result)}
    _canonical_json(observations)
    return deepcopy(result), observations
