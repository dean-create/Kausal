"""确定性全帧字节证据；不认证来源、研究正确性或执行权限。"""

from __future__ import annotations

from collections import Counter
from copy import deepcopy
from datetime import date, datetime, time, timezone
import hashlib
import math
import struct
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from .errors import EngineError
from .managed_lineage import fingerprint_lineage
from .research_identity import _canonical_json, _frame, _framed

if TYPE_CHECKING:
    from pandas import DataFrame


def _cell(value, field):
    if value is None: return ["none"]
    if value is pd.NA: return ["pd.NA"]
    if value is pd.NaT: return ["pd.NaT"]
    if type(value) is str: return ["str", value]
    if type(value) is bool or isinstance(value, np.bool_): return ["bool", bool(value)]
    if type(value) is int or isinstance(value, np.signedinteger):
        if -(2**63) <= value < 2**63: return ["int64", str(int(value))]
    elif type(value) is float or isinstance(value, np.float64):
        tag = "nan" if math.isnan(value) else "+inf" if value == math.inf else "-inf" if value == -math.inf else "finite"
        return ["float64", tag, struct.pack(">d", value).hex()]
    elif type(value) in (pd.Timestamp, datetime, date, time):
        zone = getattr(value, "tzinfo", None)
        if zone is not None and not isinstance(zone, (timezone, ZoneInfo)):
            raise EngineError("INVALID_ARGUMENT", "日期时区仅支持标准固定偏移或ZoneInfo；不隐式转换。", field=field)
        return [type(value).__name__, value.isoformat(), str(zone) if zone is not None else None,
                getattr(value, "fold", 0)]
    raise EngineError("INVALID_ARGUMENT", "不支持该单元格类型或整数范围；不隐式转换为文本或浮点。", field=field)


def fingerprint_frame(frame: DataFrame, *, components: list | tuple) -> dict:
    """按列读取全部非身份值，保留完整UTF-8、signed64与float64位。

    columns声明全部列；contentHash只绑定非身份列schema/值；身份另由lineage绑定。
    调用方须核完整proof，不能只比较contentHash。忽略index/attrs且不修改输入。
    只支持reader/有限变换的string、Int64/Float64、bool及常规日期；其他dtype拒绝。
    """
    _frame(frame, "frame", allow_empty=True)
    lineage = fingerprint_lineage(frame, components=components)
    identity_columns = {entry["column"] for entry in lineage["components"]}
    columns = []
    for name in frame.columns:
        if type(name) is not str:
            raise EngineError("INVALID_ARGUMENT", "列名必须是原生UTF-8文本。", field="frame.columns")
        try: name.encode("utf-8")
        except UnicodeError as error:
            raise EngineError("INVALID_ARGUMENT", "列名必须是有效UTF-8。", field="frame.columns") from error
        dtype = frame[name].dtype
        supported = (isinstance(dtype, (pd.StringDtype, pd.DatetimeTZDtype))
                     or str(dtype) in {"object", "bool", "boolean", "int64", "Int64", "float64", "Float64"}
                     or isinstance(dtype, np.dtype) and dtype.kind == "M")
        if not supported:
            raise EngineError("INVALID_ARGUMENT", "当前帧证据不支持该dtype；不隐式转换。", field=f"frame.{name}.dtype")
        columns.append({"name": name, "dtype": str(dtype)})
    content_columns = [entry for entry in columns if entry["name"] not in identity_columns]
    header = {"schema": "killstata_frame_content", "version": 1, "rows": len(frame), "columns": content_columns}
    digest = hashlib.sha256(b"KillStata.frame.content.v1\0" + _framed(_canonical_json(header)))
    for entry in content_columns:
        name = entry["name"]
        for position, value in enumerate(frame[name]):
            field = f"frame.{name}[position={position}]"
            try: encoded = _canonical_json(_cell(value, field))
            except UnicodeError as error:
                raise EngineError("INVALID_ARGUMENT", "单元格文本必须是有效UTF-8。", field=field) from error
            digest.update(_framed(encoded))
    return {"schema": "killstata_frame_proof", "version": 1, "rows": len(frame), "columns": columns,
            "contentHash": digest.hexdigest(), "lineage": lineage}


def _preview_hash(domain, value):
    return hashlib.sha256(("KillStata.preview." + domain + ".v1\0").encode() + _canonical_json(value)).hexdigest()


def _preview_state(frame, components, keys=(), units=None):
    from .data_profile import _column, _key

    proof = fingerprint_frame(frame, components=components)
    mapping = [[None if value is None or value is pd.NA else value for value in row]
               for row in frame[[entry["column"] for entry in proof["lineage"]["components"]]].itertuples(index=False, name=None)]
    identity = {entry["column"] for entry in proof["lineage"]["components"]}
    data = frame.drop(columns=list(identity)); columns = []
    for index, name in enumerate(data.columns):
        column = _column(data[name], index, {"columns": {}, "labels": {}})
        del column["readDiagnostics"]; columns.append(column)
    key_facts = []
    for names in keys:
        if any(name not in data.columns for name in names):
            key_facts.append({"columns": list(names), "status": "unavailable"}); continue
        key = _key(data, list(names), "explicit_merge", list(range(len(frame))), True)
        for example in key["examples"]:
            position = example.pop("sourcePosition")
            example.update(framePosition=position, mapping=mapping[position])
        key_facts.append(key)
    unit_state = deepcopy(units) if units is not None else {"status": "unknown", "count": None, "keys": None}
    statistics = {"scope": "full_frame", "rows": len(frame), "columns": columns, "keys": key_facts,
                  "duplicateRows": int(data.duplicated(keep=False).sum()) if len(data.columns) else len(data),
                  "duplicateExcessRows": int(data.duplicated().sum()) if len(data.columns) else max(0, len(data) - 1),
                  "units": unit_state}
    return {"proof": proof, "mapping": mapping, "statistics": statistics}


def _source_counts(state):
    declarations = state["proof"]["lineage"]["components"]
    counts = {(entry["source_ref"], entry["namespace"]): Counter() for entry in declarations}
    for row in state["mapping"]:
        # self-merge相同源的左右身份列，在一个物理行只计一次原ID。
        for source, namespace, original in {(entry["source_ref"], entry["namespace"], value)
                                             for entry, value in zip(declarations, row) if value is not None}:
            counts[(source, namespace)][original] += 1
    return counts


def _identity_delta(before, after):
    prior = {}
    for state in before.values():
        for source, counts in _source_counts(state).items():
            prior[source] = prior.get(source, Counter()) | counts
    following = _source_counts(after); sources = []
    for source in dict.fromkeys([*prior, *following]):
        left = prior.get(source, Counter()); right = following.get(source, Counter())
        removed = sorted(left.keys() - right.keys()); added = sorted(right.keys() - left.keys())
        expanded = sorted(key for key in left.keys() & right.keys() if right[key] > left[key])
        sources.append({"source_ref": source[0], "namespace": source[1], "retained": len(left.keys() & right.keys()),
                        "removed": len(removed), "added": len(added), "expanded": sum(right[key] - left[key] for key in expanded),
                        "beforeOccurrences": sum(left.values()), "afterOccurrences": sum(right.values()),
                        "examples": {"removed": removed[:5], "added": added[:5],
                                     "expanded": [{"rowId": key, "before": left[key], "after": right[key]} for key in expanded[:5]]}})
    return {"semantics": "source_row_per_physical_row_inputs_max_union", "sources": sources}


def _observed_cutoff(frame, column, by, lower, upper):
    from .data_profile import _value

    groups = {}
    for position, values in enumerate(frame[by].itertuples(index=False, name=None) if by else [()] * len(frame)):
        key = _canonical_json([_cell(value, "winsor.group") for value in values])
        if key not in groups:
            lo = lower.iloc[position] if isinstance(lower, pd.Series) else lower
            hi = upper.iloc[position] if isinstance(upper, pd.Series) else upper
            groups[key] = {"values": [_value(value) for value in values], "lower": _value(lo), "upper": _value(hi), "rows": 0}
        groups[key]["rows"] += 1
    return {"column": column, "by": list(by), "groups": list(groups.values())}


def prepare_managed_data_with_preview(manifest_path, plan, *, prefix_cache=None) -> tuple:
    """同一次固定reader/算法返回实际候选表与预览；不授予执行权限。"""
    from .managed_data import _plan, prepare_managed_data

    implementation = {"algorithm": "managed_data_preview", "algorithmVersion": 1,
                      "pandas": pd.__version__, "numpy": np.__version__}
    result = {"schema": "killstata_data_change_preview", "version": 1, "status": "failed", "algorithmVersion": 1,
              "plan": None, "planHash": None, "implementation": implementation, "reads": [], "steps": [], "final": None, "error": None}
    states = {}; origins = {}; units_by_frame = {}; context = {"stepIndex": None, "parameters": None, "before": {}}
    pending = {}; prefix = None

    def observe(event, **values):
        nonlocal context, pending, prefix
        if event == "read":
            read = deepcopy(values["read"])
            unit_state = {"status": "unknown", "count": None, "keys": None}
            units_by_frame[read["name"]] = unit_state
            state = _preview_state(values["frame"], values["components"], units=unit_state)
            result["reads"].append({**read, "state": state}); states[read["name"]] = state
            origins[read["name"]] = {"kind": "read", "inputName": read["inputName"],
                                     "receiptHash": _preview_hash("receipt", read["receipt"])}
            context["before"][read["name"]] = state
        elif event == "before":
            parameters = deepcopy(values["parameters"]); before = {}
            for name, (frame, components) in values["frames"].items():
                keys = [parameters[side + "On"] for side in ("left", "right") if parameters.get(side) == name] if parameters["kind"] == "merge" else []
                before[name] = _preview_state(frame, components, keys, units=units_by_frame[name])
            context = {"stepIndex": values["index"], "parameters": parameters, "before": before}
            refs = [parameters["left"], parameters["right"]] if parameters["kind"] == "merge" else [parameters["input"]]
            direct = [{"name": name, "proof": before[name]["proof"], "origin": origins[name]} for name in refs]
            # 原有序reads也绑定别名/读法；全计划hash不进入独立prefix。
            if prefix is None: prefix = _preview_hash("reads", [{"name": read["name"], "origin": origins[read["name"]]} for read in result["reads"]])
            parameters_hash = _preview_hash("parameters", parameters)
            prefix = _preview_hash("prefix", {"previous": prefix, "parametersHash": parameters_hash,
                                               "directInputs": direct, "implementation": implementation})
            pending = {"index": values["index"], "parameters": parameters, "parametersHash": parameters_hash,
                       "prefixHash": prefix, "directInputs": direct, "before": before, "effective": {"cutoffs": []}}
        elif event == "cutoff":
            pending["effective"]["cutoffs"].append(_observed_cutoff(**values))
        elif event == "after":
            params = pending["parameters"]
            if params["kind"] == "unit":
                prior = units_by_frame[params["input"]]
                prior_count = prior["count"] if prior["status"] == "changed" else 0
                prior_keys = prior["keys"] if prior["status"] == "changed" else []
                after_units = {"status": "changed", "count": prior_count + values["fact"]["changed"]["cells"],
                               "keys": list(dict.fromkeys([*prior_keys, params["column"]]))}
            elif params["kind"] == "merge":
                refs = list(dict.fromkeys([params["left"], params["right"]]))
                priors = [units_by_frame[r] for r in refs]
                if all(p["status"] == "unknown" for p in priors):
                    after_units = {"status": "unknown", "count": None, "keys": None}
                else:
                    after_units = {"status": "changed",
                                   "count": sum(p["count"] for p in priors if p["status"] == "changed"),
                                   "keys": list(dict.fromkeys(k for p in priors if p["status"] == "changed" for k in p["keys"]))}
            else:
                after_units = deepcopy(units_by_frame[params["input"]])
            output = params["output"]
            units_by_frame[output] = after_units
            after = _preview_state(values["frame"], values["components"], units=after_units)
            result["steps"].append({**pending, "after": after, "changed": deepcopy(values["fact"]["changed"]),
                                    "identityDelta": _identity_delta(pending["before"], after)})
            if prefix_cache is not None:
                prefix_cache.record(result["steps"][-1], values["frame"], values["components"])
            states[output] = after
            origins[output] = {"kind": "step", "index": pending["index"], "prefixHash": pending["prefixHash"]}
        elif event == "recheck":
            context = {"stepIndex": None, "parameters": None, "before": {read["name"]: read["state"] for read in result["reads"]}}
            if prefix_cache is not None: prefix_cache.assert_current()

    def restore(index, parameters, frames):
        restored = prefix_cache.restore(pending, frames)
        if restored is None: return None
        frame, fact, effective = restored
        pending["effective"] = effective
        return frame, fact

    try:
        result["plan"] = _plan(plan); result["planHash"] = _preview_hash("plan", result["plan"])
        options = {"_restore_step": restore} if prefix_cache is not None else {}
        prepared = prepare_managed_data(manifest_path, result["plan"], _observe=observe, **options)
    except EngineError as error:
        result["error"] = {"code": error.code, "message": error.message_zh, "field": error.field, **context}
        return None, result
    result.update(status="ready", final=states[result["plan"]["data"]])
    return prepared, result


def preview_managed_data(manifest_path, plan, *, prefix_cache=None) -> dict:
    """同一固定reader/算法的全量预演；不拟合，不签发批准或completed。"""
    return prepare_managed_data_with_preview(manifest_path, plan, prefix_cache=prefix_cache)[1]
