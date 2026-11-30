"""固定输入的有限数据准备；不批准计划、不估计、不认证研究完成。"""
from __future__ import annotations

from copy import deepcopy
from datetime import date, datetime
import hashlib
import json
import math
from numbers import Integral, Real
import operator
import os
from pathlib import Path
import re
import stat

import pandas as pd

from . import tables
from .errors import EngineError
from .managed_lineage import fingerprint_lineage

_PREFIX = "__ks_managed_row_"
_MAX_JSON = 2 * 1024 * 1024
_SAFE_INT = 2**53 - 1
_UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"


def _fail(field, code="INVALID_ARGUMENT"):
    raise EngineError(code, "受管数据参数、固定输入或来源证据无效；没有执行估计。", field=field)


def _fields(value, fields, field):
    if type(value) is not dict or set(value) != set(fields): _fail(field)
    return value


def _text(value, field, maximum=256):
    if not isinstance(value, str) or not value.strip() or any(ord(c) < 32 or ord(c) == 127 for c in value): _fail(field)
    try:
        if len(value.encode("utf-8")) > maximum: _fail(field)
    except UnicodeError: _fail(field)
    return value


def _alias(value):
    if not isinstance(value, str) or re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}", value) is None: _fail("frame")
    return value


def _names(value, field, minimum=1, maximum=30):
    if type(value) is not list or not minimum <= len(value) <= maximum: _fail(field)
    names = [_text(v, field) for v in value]
    if len(set(names)) != len(names): _fail(field)
    return names


def _number(value, field):
    if type(value) not in (int, float) or (type(value) is int and abs(value) > _SAFE_INT): _fail(field)
    if type(value) is float and (not math.isfinite(value) or value.is_integer() and abs(value) > _SAFE_INT): _fail(field)
    return value


def _choice(value, choices, field):
    if value not in choices: _fail(field)


def _scalar(value):
    if type(value) in (bool, str):
        if isinstance(value, str):
            try:
                if "\0" in value or len(value.encode("utf-8")) > 256: _fail("value")
            except UnicodeError: _fail("value")
        return type(value).__name__, value
    if type(value) in (int, float): return "number", _number(value, "value")
    _fields(value, ["type", "value"], "value")
    if value["type"] == "integer":
        text = value["value"]
        if not isinstance(text, str) or re.fullmatch(r"0|-?[1-9][0-9]{0,18}", text) is None or not -(2**63) <= int(text) < 2**63 or abs(int(text)) <= _SAFE_INT: _fail("value.integer")
        return "integer", int(text)
    if value["type"] == "date":
        try:
            parsed = date.fromisoformat(value["value"])
            if parsed.isoformat() != value["value"]: _fail("value.date")
            return "date", parsed
        except (ValueError, TypeError): _fail("value.date")
    _fail("value.type")


def _reads(raw):
    if type(raw) is not list or not 1 <= len(raw) <= 10: _fail("reads")
    aliases = set()
    for r in raw:
        _fields(r, ["name", "inputName"], "reads"); name = _alias(r["name"]); filename = _text(r["inputName"], "inputName", 200)
        if name in aliases or filename != filename.strip() or filename.startswith(".") or any(c in filename for c in ("/", "\\")) or re.search(r"\.(csv|tsv|xls|xlsx|xlsm)$", filename, re.I) is None: _fail("reads")
        aliases.add(name)
    return raw


def _plan(plan):
    _fields(plan, ["version", "reads", "steps", "data", "model"], "plan")
    try:
        if len(json.dumps(plan, allow_nan=False).encode()) > 48 * 1024: _fail("plan.size")
    except (TypeError, ValueError, UnicodeError): _fail("plan.json")
    if type(plan["version"]) is not int or plan["version"] != 1: _fail("plan.version")
    _reads(plan["reads"]); frames = {r["name"] for r in plan["reads"]}
    if type(plan["steps"]) is not list or len(plan["steps"]) > 30: _fail("steps")
    for step in plan["steps"]:
        if type(step) is not dict: _fail("step")
        kind = step.get("kind")
        fields = {"merge": ["kind", "left", "right", "output", "leftOn", "rightOn", "relationship", "how", "suffixes"],
                  "filter": ["kind", "input", "output", "predicates", "match", "missing"],
                  "winsor": ["kind", "input", "output", "columns", "lower", "upper", "by", "interpolation", "missing"],
                  "unit": ["kind", "input", "output", "column", "factor", "from", "to"]}
        if not isinstance(kind, str) or kind not in fields: _fail("step.kind")
        _fields(step, fields[kind], "step")
        for ref in ([step["left"], step["right"]] if kind == "merge" else [step["input"]]):
            if _alias(ref) not in frames: _fail("step.input")
        output = _alias(step["output"])
        if output in frames: _fail("step.output")
        if kind == "merge":
            if len(_names(step["leftOn"], "leftOn", maximum=10)) != len(_names(step["rightOn"], "rightOn", maximum=10)): _fail("merge.keys")
            _choice(step["relationship"], ("one_to_one", "many_to_one", "one_to_many", "many_to_many"), "relationship")
            _choice(step["how"], ("inner", "left", "right", "outer"), "how")
            suffixes = step["suffixes"]
            if type(suffixes) is not list or len(suffixes) != 2 or suffixes[0] == suffixes[1]: _fail("suffixes")
            for value in suffixes:
                try:
                    if type(value) is not str or "\0" in value or len(value.encode("utf-8")) > 32: _fail("suffixes")
                except UnicodeError: _fail("suffixes")
        elif kind == "filter":
            _choice(step["match"], ("all", "any"), "match"); _choice(step["missing"], ("include", "exclude"), "missing")
            if type(step["predicates"]) is not list or not 1 <= len(step["predicates"]) <= 20: _fail("predicates")
            for p in step["predicates"]:
                if type(p) is not dict: _fail("predicate")
                op = p.get("op"); _text(p.get("column"), "predicate.column")
                if op in ("is_missing", "not_missing"): _fields(p, ["column", "op"], "predicate")
                elif op in ("in", "not_in"):
                    _fields(p, ["column", "op", "values"], "predicate")
                    if type(p["values"]) is not list or not 1 <= len(p["values"]) <= 100: _fail("predicate.values")
                    for v in p["values"]: _scalar(v)
                else:
                    _fields(p, ["column", "op", "value"], "predicate"); _choice(op, ("eq", "ne", "lt", "le", "gt", "ge"), "predicate.op")
                    family, _ = _scalar(p["value"])
                    if op not in ("eq", "ne") and family not in ("number", "integer", "date"): _fail("predicate.value")
        elif kind == "winsor":
            _names(step["columns"], "columns"); _names(step["by"], "by", 0, 10)
            lower = _number(step["lower"], "lower"); upper = _number(step["upper"], "upper")
            if not 0 <= lower < upper <= 1 or step["interpolation"] != "linear" or step["missing"] != "preserve": _fail("winsor")
        else:
            _text(step["column"], "column"); _text(step["from"], "from"); _text(step["to"], "to")
            if _number(step["factor"], "factor") <= 0: _fail("factor")
        frames.add(output)
    if _alias(plan["data"]) not in frames: _fail("data")
    model = _fields(plan["model"], ["engine", "intercept", "weights", "vcov", "ssc", "fixef_rm", "collin_tol"], "model")
    if model["engine"] != "pyfixest.feols@0.60.0" or type(model["intercept"]) is not bool: _fail("model")
    _choice(model["vcov"], ("iid", "hetero", "HC1", "HC2", "HC3", "CRV1", "CRV3"), "model.vcov")
    _choice(model["fixef_rm"], ("singleton", "none"), "model.fixef_rm")
    if not 0 < _number(model["collin_tol"], "model.collin_tol") < 1: _fail("model.collin_tol")
    ssc = _fields(model["ssc"], ["k_adj", "k_fixef", "G_adj", "G_df"], "model.ssc")
    if type(ssc["k_adj"]) is not bool or type(ssc["G_adj"]) is not bool: _fail("model.ssc")
    _choice(ssc["k_fixef"], ("none", "full", "nonnested"), "model.ssc"); _choice(ssc["G_df"], ("min", "conventional"), "model.ssc")
    if model["weights"] is not None:
        w = _fields(model["weights"], ["column", "type"], "model.weights"); _text(w["column"], "model.weights.column"); _choice(w["type"], ("aweights", "fweights"), "model.weights.type")
    return deepcopy(plan)


def _stamp(value):
    return value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns, value.st_mode


def _directories(directory, optional=False):
    for current in [*reversed(directory.parents), directory]:
        try: value = current.lstat()
        except FileNotFoundError:
            if optional: return False
            raise
        if not stat.S_ISDIR(value.st_mode): _fail("input.path")
    return True


def _stat(file, optional=False):
    if not _directories(file.parent, optional): return None
    try: value = file.lstat()
    except FileNotFoundError:
        if optional: return None
        raise
    if not stat.S_ISREG(value.st_mode): _fail("input.file")
    return _stamp(value)


def _bytes(file, metadata=False):
    before = _stat(file)
    if metadata and before[2] > _MAX_JSON: _fail("input.size")
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if before != _stamp(os.fstat(fd)): _fail("input.changed", "DATA_SNAPSHOT_UNSTABLE")
        digest = hashlib.sha256(); chunks = []; count = 0
        while chunk := os.read(fd, 64 * 1024):
            count += len(chunk)
            if count > before[2]: _fail("input.changed", "DATA_SNAPSHOT_UNSTABLE")
            digest.update(chunk)
            if metadata: chunks.append(chunk)
        if count != before[2] or before != _stamp(os.fstat(fd)) or before != _stat(file): _fail("input.changed", "DATA_SNAPSHOT_UNSTABLE")
        return {"sha256": digest.hexdigest(), "bytes": count}, b"".join(chunks)
    finally: os.close(fd)


def _json(raw):
    def pairs(items):
        out = {}
        for key, value in items:
            if key in out: _fail("json.duplicate")
            out[key] = value
        return out
    try: return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_constant=lambda _: _fail("json.finite"))
    except (ValueError, UnicodeError): _fail("json")


def _confirmation(spec, sha, excel):
    if type(spec) is not dict or spec.get("sha256") and spec["sha256"] != sha: _fail("confirmation.sha256")
    if not excel: return
    _fields(spec, ["sha256", "sheet", "headerRows", "nameRow", "namesMode", "footerRows", "textColumns", "textColumnIndexes", "confirmedBy"], "confirmation")
    if spec["confirmedBy"] != "user" or spec["sha256"] != sha: _fail("confirmation.user")
    _text(spec["sheet"], "confirmation.sheet")
    hr, fr = spec["headerRows"], spec["footerRows"]
    if type(hr) is not int or not 0 <= hr <= 20 or type(fr) is not int or not 0 <= fr <= 200: _fail("confirmation.rows")
    if hr:
        if type(spec["nameRow"]) is not int or not 1 <= spec["nameRow"] <= hr or spec["namesMode"] not in ("row", "combine"): _fail("confirmation.header")
    elif spec["nameRow"] is not None or spec["namesMode"] is not None: _fail("confirmation.header")
    if type(spec["textColumns"]) is not list or len(spec["textColumns"]) > 200 or any(type(v) is not str for v in spec["textColumns"]): _fail("confirmation.textColumns")
    if type(spec["textColumnIndexes"]) is not list or len(spec["textColumnIndexes"]) > 200 or any(type(v) is not int or v < 0 for v in spec["textColumnIndexes"]): _fail("confirmation.textColumnIndexes")


def _columns(frame, names):
    for name in names:
        if name.startswith(_PREFIX) or name not in frame.columns: _fail("step.column")


def _numeric(series):
    if not pd.api.types.is_numeric_dtype(series.dtype) or pd.api.types.is_bool_dtype(series.dtype): _fail("step.numeric")
    for value in series.dropna():
        if not math.isfinite(value) or isinstance(value, Integral) and abs(value) > _SAFE_INT: _fail("step.precision")


def _operand(value, family):
    if pd.isna(value): return pd.NA
    if family == "integer":
        if isinstance(value, Integral) and not isinstance(value, bool): return int(value)
        if isinstance(value, str) and re.fullmatch(r"0|-?[1-9][0-9]{0,18}", value) and -(2**63) <= int(value) < 2**63: return int(value)
    elif family == "date":
        if isinstance(value, str):
            try:
                parsed = date.fromisoformat(value)
                if parsed.isoformat() == value: return parsed
            except ValueError: pass
        if isinstance(value, datetime) and value.tzinfo is None and value.time() == datetime.min.time(): return value.date()
        if type(value) is date: return value
    elif family == "str" and isinstance(value, str): return value
    elif family == "bool" and isinstance(value, bool): return value
    elif family == "number" and isinstance(value, Real) and not isinstance(value, bool) and math.isfinite(value): return value
    _fail("predicate.type")


def _predicate(frame, p):
    series = frame[p["column"]]; op = p["op"]
    if op in ("is_missing", "not_missing"): return (series.isna() if op == "is_missing" else series.notna()).astype("boolean")
    operands = [_scalar(v) for v in (p["values"] if op in ("in", "not_in") else [p["value"]])]
    if len({kind for kind, _ in operands}) != 1: _fail("predicate.types")
    family = operands[0][0]; actual = [_operand(v, family) for v in series]; wanted = [v for _, v in operands]
    compare = {"eq": operator.eq, "ne": operator.ne, "lt": operator.lt, "le": operator.le, "gt": operator.gt, "ge": operator.ge}
    values = [pd.NA if v is pd.NA else ((v in wanted) if op == "in" else (v not in wanted) if op == "not_in" else compare[op](v, wanted[0])) for v in actual]
    return pd.Series(values, index=frame.index, dtype="boolean")


def _fact(frame, components):
    return {"rows": len(frame), "lineage": fingerprint_lineage(frame, components=components)}


def _step(step, frames):
    kind = step["kind"]; refs = [step["left"], step["right"]] if kind == "merge" else [step["input"]]
    before = {ref: _fact(*frames[ref]) for ref in refs}; changed = {"rows": 0, "cells": 0, "columns": {}}
    if kind == "merge":
        left, lc = frames[step["left"]]; right, rc = frames[step["right"]]
        _columns(left, step["leftOn"]); _columns(right, step["rightOn"])
        if any(left[a].dtype != right[b].dtype for a, b in zip(step["leftOn"], step["rightOn"])): _fail("merge.key_type")
        # 沿checked_merge声明的唯一性关系，以pandas validate校验；支持不同键和明确suffixes。
        def side(frame, components, side):
            renamed = {c[0]: f"{_PREFIX}{step['output']}_{side}_{i}" for i, c in enumerate(components)}
            return frame.rename(columns=renamed), [(renamed[c], source, namespace) for c, source, namespace in components]
        left, lc = side(left, lc, "L"); right, rc = side(right, rc, "R")
        try:
            out = left.merge(right, left_on=step["leftOn"], right_on=step["rightOn"], how=step["how"], validate=step["relationship"], suffixes=tuple(step["suffixes"]), sort=False)
        except (ValueError, TypeError) as error:
            raise EngineError("INVALID_ARGUMENT", "合并键、关系或列名冲突；没有去重、转换或缩减合并范围。", field="merge") from error
        components = lc + rc
        if out.columns.has_duplicates: _fail("merge.columns")
        for column, _, _ in components:
            values = out[column]
            if any(v is not None and v is not pd.NA and not isinstance(v, str) for v in values): _fail("merge.identity")
            out[column] = pd.Series(values, index=out.index, dtype="string")
    else:
        original, components = frames[step["input"]]; out = original.copy(deep=True)
        if kind == "filter":
            _columns(out, [p["column"] for p in step["predicates"]]); mask = pd.Series(step["match"] == "all", index=out.index, dtype="boolean")
            for predicate in step["predicates"]:
                current = _predicate(out, predicate); mask = mask & current if step["match"] == "all" else mask | current
            out = out.loc[mask.fillna(step["missing"] == "include")].copy()
        else:
            columns = step["columns"] if kind == "winsor" else [step["column"]]
            _columns(out, columns + (step["by"] if kind == "winsor" else []))
            if kind == "winsor" and set(columns) & set(step["by"]): _fail("winsor.group_column")
            changed_rows = pd.Series(False, index=out.index)
            for column in columns:
                _numeric(out[column]); source = out[column]
                if kind == "unit":
                    values = [pd.NA if pd.isna(v) else (int(v) * step["factor"] if isinstance(v, Integral) else v * step["factor"]) for v in source]
                    for v in values:
                        if v is not pd.NA and (not math.isfinite(v) or isinstance(v, Integral) and not -(2**63) <= v < 2**63
                                               or isinstance(v, float) and v.is_integer() and abs(v) > _SAFE_INT): _fail("unit.overflow")
                    integral = pd.api.types.is_integer_dtype(source.dtype) and type(step["factor"]) is int
                    out[column] = pd.Series(values, index=out.index, dtype="Int64" if integral else "Float64")
                else:
                    work = source.astype("Float64")
                    if step["by"]:
                        group = out.groupby(step["by"], dropna=False, sort=False)[column]
                        lo = group.transform(lambda s: s.quantile(step["lower"], interpolation="linear"))
                        hi = group.transform(lambda s: s.quantile(step["upper"], interpolation="linear"))
                    else: lo, hi = work.quantile(step["lower"], interpolation="linear"), work.quantile(step["upper"], interpolation="linear")
                    out[column] = work.clip(lower=lo, upper=hi)
                different = (~(source.eq(out[column]) | (source.isna() & out[column].isna()))).fillna(True)
                count = int(different.sum()); changed["columns"][column] = count; changed["cells"] += count; changed_rows |= different
            changed["rows"] = int(changed_rows.sum())
    out = out.reset_index(drop=True); out.attrs = {}
    return (out, components), {"parameters": deepcopy(step), "before": before, "after": _fact(out, components), "changed": changed}


def prepare_managed_data(manifest_path, plan) -> dict:
    """只准备固定数据与完整来源；返回值不包含执行授权或completed认证。"""
    plan = _plan(plan)
    try:
        if not isinstance(manifest_path, (str, os.PathLike)): _fail("manifest.path")
        text = os.fspath(manifest_path)
        if not isinstance(text, str): _fail("manifest.path")
        _text(text, "manifest.path", 8192); manifest = Path(text)
        if not manifest.is_absolute() or str(manifest) != text or str(manifest.absolute()) != text or ".." in manifest.parts or "\\" in text or manifest.name != "manifest.json": _fail("manifest.path")
        root = manifest.parent; workspace = root.parent.parent.parent
        if root.parent.name != ".ks-managed" or root.parent.parent.name != "inputs" or re.fullmatch(_UUID, root.name) is None or re.fullmatch(_UUID, workspace.name) is None: _fail("manifest.path")
        stamps = {manifest: _stat(manifest)}; _, raw = _bytes(manifest, True); doc = _json(raw)
        _fields(doc, ["schema", "version", "status", "workspaceId", "workspaceRoot", "runId", "reads", "inputs"], "manifest")
        if doc["schema"] != "killstata_managed_inputs" or type(doc["version"]) is not int or doc["version"] != 1 or doc["status"] != "prepared" or doc["workspaceRoot"] != str(workspace) or doc["workspaceId"] != workspace.name or doc["runId"] != root.name or _reads(doc["reads"]) != plan["reads"]: _fail("manifest.binding")
        names = list(dict.fromkeys(r["inputName"] for r in plan["reads"])); inputs = root / "inputs"
        if type(doc["inputs"]) is not list or len(doc["inputs"]) != len(names): _fail("manifest.inputs")
        records = {}
        for name, record in zip(names, doc["inputs"]):
            _fields(record, ["inputName", "sha256", "bytes", "confirmation", "effectiveReadSHA256"], "manifest.input")
            if record["inputName"] != name or record["effectiveReadSHA256"] is not None: _fail("manifest.input")
            file = inputs / name; spec = inputs / ".ks-meta" / (name + ".read.json")
            stamps[file] = _stat(file); stamps[spec] = _stat(spec, True); records[name] = record
        for name, record in records.items():
            actual, _ = _bytes(inputs / name)
            if type(record["bytes"]) is not int or actual != {"sha256": record["sha256"], "bytes": record["bytes"]}: _fail("input.sha256", "DATA_FINGERPRINT_MISMATCH")
            spec = inputs / ".ks-meta" / (name + ".read.json"); excel = Path(name).suffix.lower() in (".xls", ".xlsx", ".xlsm")
            if record["confirmation"] is None:
                if stamps[spec] is not None or excel: _fail("confirmation.missing")
            else:
                confirmation = _fields(record["confirmation"], ["sha256", "bytes"], "confirmation.fingerprint")
                actual, contents = _bytes(spec, True)
                if type(confirmation["bytes"]) is not int or actual != confirmation: _fail("confirmation.fingerprint")
                _confirmation(_json(contents), record["sha256"], excel)
        frames = {}; reads = []
        for r in plan["reads"]:
            column = _PREFIX + r["name"]
            frame = tables.read_table(inputs / r["inputName"], row_id_column=column, cache=False, verbose=False)
            if any(str(c).startswith(_PREFIX) and c != column for c in frame.columns): _fail("read.identity_collision")
            receipt = deepcopy(frame.attrs["read_receipt"])
            if receipt["sha256"] != records[r["inputName"]]["sha256"]: _fail("read.sha256", "DATA_FINGERPRINT_MISMATCH")
            component = (column, r["name"], receipt["rowIdentity"]["namespace"]); _fact(frame, [component])
            frames[r["name"]] = (frame, [component]); reads.append({**r, "receipt": receipt})
        steps = []
        for index, step in enumerate(plan["steps"]):
            frames[step["output"]], fact = _step(step, frames); steps.append({"index": index, **fact})
        for file, expected in stamps.items():
            if _stat(file, expected is None) != expected: _fail("input.changed", "DATA_SNAPSHOT_UNSTABLE")
        data, components = frames[plan["data"]]
        return {"data": data, "components": components, "reads": reads, "steps": steps}
    except OSError as error:
        raise EngineError("DATA_SNAPSHOT_FAILED", "固定输入无法稳定读取；没有执行估计。", field="manifest.inputs") from error
