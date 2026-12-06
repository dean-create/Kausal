"""固定输入的有限数据准备；不批准计划、不估计、不认证研究完成。"""
from __future__ import annotations

import argparse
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
from .fs_safety import safe_open_read_flags
from .managed_lineage import fingerprint_lineage

_PREFIX = "__ks_managed_row_"
_MAX_JSON = 2 * 1024 * 1024
_SAFE_INT = 2**53 - 1
_UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
_THOUSANDS_RE = re.compile(r"^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$", re.ASCII)
_INT_RE = re.compile(r"^[+-]?\d+$", re.ASCII)
_NONFINITE_LITERALS = {"nan", "inf", "+inf", "-inf", "infinity", "+infinity", "-infinity"}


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
        if name in aliases or filename != filename.strip() or filename.startswith(".") or any(c in filename for c in ("/", "\\")) or re.search(r"\.(csv|tsv|xls|xlsx|xlsm|dta|sav|parquet)$", filename, re.I) is None: _fail("reads")
        aliases.add(name)
    return raw


def _code_ref(value):
    if type(value) is not dict: _fail("codeRef")
    if value.get("kind") == "method_package":
        _fields(value, ["kind", "packageId", "contentHash", "selectionRevision"], "codeRef")
        if type(value["packageId"]) is not str or re.fullmatch(_UUID, value["packageId"]) is None: _fail("codeRef.packageId")
        digest, field = value["contentHash"], "selectionRevision"
    else:
        _fields(value, ["kind", "path", "sha256", "bytes"], "codeRef")
        if value["kind"] != "workspace_python" or type(value["path"]) is not str: _fail("codeRef.path")
        name = value["path"]
        # Match ECMAScript trim used by the shared Node parser, without Unicode normalization.
        whitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
        try:
            if len(name.encode("utf-8")) > 300 or re.search(r"[\\:\x00-\x1f\x7f]", name) or not name.endswith(".py"):
                _fail("codeRef.path")
        except UnicodeError: _fail("codeRef.path")
        if any(not part or part.startswith(".") or part != part.strip(whitespace) for part in name.split("/")): _fail("codeRef.path")
        digest, field = value["sha256"], "bytes"
    if type(digest) is not str or re.fullmatch(r"[a-f0-9]{64}", digest) is None: _fail("codeRef.sha256")
    number = _number(value[field], "codeRef." + field)
    if number < 1 or number != int(number) or field == "bytes" and number > 512 * 1024: _fail("codeRef." + field)


_FEOLS_ENGINE_RE = re.compile(r"^pyfixest\.feols(?:@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))?$")


def _is_supported_feols_engine(value: object) -> bool:
    if type(value) is not str:
        return False
    match = _FEOLS_ENGINE_RE.fullmatch(value)
    if not match:
        return False
    if match.group(1) is None:
        return True
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    return major == 0 and 60 <= minor <= 70 and patch >= 0


def _plan(plan):
    fields = ["version", "reads", "steps", "data", "model"]
    if type(plan) is dict and "codeRef" in plan: fields.append("codeRef")
    if type(plan) is dict and "acknowledgeSampleLoss" in plan: fields.append("acknowledgeSampleLoss")
    _fields(plan, fields, "plan")
    if "acknowledgeSampleLoss" in plan and type(plan["acknowledgeSampleLoss"]) is not bool: _fail("acknowledgeSampleLoss")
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
                  "unit": ["kind", "input", "output", "column", "factor", "from", "to"],
                  "coerce_numeric": ["kind", "input", "output", "columns", "on_error", "strip_commas"],
                  "pad_code": ["kind", "input", "output", "columns", "width", "fillchar", "side"],
                  "deduplicate": ["kind", "input", "output", "subset", "keep", "missing", "order_by"],
                  "dropna": ["kind", "input", "output", "subset", "how"]}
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
        elif kind == "unit":
            _text(step["column"], "column"); _text(step["from"], "from"); _text(step["to"], "to")
            if _number(step["factor"], "factor") <= 0: _fail("factor")
        elif kind == "coerce_numeric":
            _names(step["columns"], "columns")
            _choice(step["on_error"], ("null", "raise"), "on_error")
            if type(step["strip_commas"]) is not bool: _fail("strip_commas")
        elif kind == "pad_code":
            _names(step["columns"], "columns")
            width = step["width"]
            if type(width) is not int or not 1 <= width <= 64: _fail("pad_code.width")
            fillchar = step["fillchar"]
            if not isinstance(fillchar, str) or len(fillchar) != 1 or ord(fillchar) < 32 or ord(fillchar) == 127: _fail("pad_code.fillchar")
            _choice(step["side"], ("left", "right"), "side")
        elif kind == "deduplicate":
            _names(step["subset"], "subset")
            _choice(step["keep"], ("first", "last", "none"), "keep")
            _choice(step["missing"], ("drop", "preserve", "group"), "missing")
            order_by = step["order_by"]
            if type(order_by) is not list or len(order_by) > 10: _fail("deduplicate.order_by")
            seen_order = set()
            for item in order_by:
                _fields(item, ["column", "ascending"], "deduplicate.order_by")
                col = _text(item["column"], "deduplicate.order_by.column")
                if col in seen_order or type(item["ascending"]) is not bool: _fail("deduplicate.order_by")
                seen_order.add(col)
        else:
            _names(step["subset"], "subset")
            _choice(step["how"], ("any", "all"), "how")
        frames.add(output)
    if _alias(plan["data"]) not in frames: _fail("data")
    if "codeRef" in plan:
        if type(plan["model"]) is not dict or plan["model"].get("engine") != "killstata.ar_f@1": _fail("codeRef")
        _code_ref(plan["codeRef"])
    if type(plan["model"]) is dict and plan["model"].get("engine") == "killstata.ar_f@1":
        from .managed_fit import _name
        model = _fields(plan["model"], ["engine", "intercept", "alpha", "instrument", "missing"], "model")
        if model["intercept"] is not True or _number(model["alpha"], "model.alpha") != .05 or model["missing"] != "error": _fail("model")
        _name(model["instrument"], "model.instrument")
        return deepcopy(plan)
    model = _fields(plan["model"], ["engine", "intercept", "weights", "vcov", "ssc", "fixef_rm", "collin_tol"], "model")
    if not _is_supported_feols_engine(model["engine"]) or type(model["intercept"]) is not bool: _fail("model")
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
    fd = os.open(file, safe_open_read_flags())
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


def _step(step, frames, _observe=None):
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
            detail = str(error).lower()
            if "suffixes" in detail or "duplicate" in detail:
                raise EngineError(
                    "INVALID_ARGUMENT",
                    "多表合并产生重名列（如连续 merge 重复使用默认 suffixes [\"\", \"_right\"] 导致同名 *_right 列冲突）；请为第 2 次及后续 merge 显式指定不同的 suffixes（如 [\"\", \"_2\"]）。",
                    field="merge",
                ) from error
            if "not unique" in detail:
                side_zh = "左表" if "left" in detail and "right" not in detail else ("右表" if "right" in detail and "left" not in detail else "左/右表")
                raise EngineError(
                    "INVALID_ARGUMENT",
                    f"合并键唯一性校验（relationship={step['relationship']}）未通过：{side_zh}在合并前全表范围内存在重复键（pandas validate 检查合并前全表唯一性，即便重复键在不匹配行上也会阻断 one_to_one）；请先对该表增加 deduplicate 步骤按合并键去重，或改用实际对应的 many_to_one / one_to_many。",
                    field="merge",
                ) from error
            raise EngineError(
                "INVALID_ARGUMENT",
                "合并键唯一性关系（relationship）不满足或键冲突；请先用 merge_check 核对关系或用 deduplicate 去重，没有自动去重或缩减合并范围。",
                field="merge",
            ) from error
        components = lc + rc
        if out.columns.has_duplicates:
            raise EngineError(
                "INVALID_ARGUMENT",
                "多表合并产生重名列（如连续 merge 重复使用默认 suffixes [\"\", \"_right\"] 导致同名 *_right 列冲突）；请为第 2 次及后续 merge 显式指定不同的 suffixes（如 [\"\", \"_2\"]）。",
                field="merge",
            )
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
        elif kind == "dropna":
            _columns(out, step["subset"])
            out = out.dropna(subset=step["subset"], how=step["how"]).copy()
        elif kind == "deduplicate":
            subset = step["subset"]; order_by = step["order_by"]
            _columns(out, list(dict.fromkeys([*subset, *(item["column"] for item in order_by)])))
            if order_by:
                work = out.sort_values(by=[item["column"] for item in order_by], ascending=[item["ascending"] for item in order_by], kind="mergesort", na_position="last")
            else:
                work = out
            keep_arg = False if step["keep"] == "none" else step["keep"]
            na_mask = work[subset].isna().any(axis=1)
            if step["missing"] == "drop":
                candidates = work.loc[~na_mask]
                kept = set(candidates.loc[~candidates.duplicated(subset=subset, keep=keep_arg)].index.tolist())
            elif step["missing"] == "preserve":
                candidates = work.loc[~na_mask]
                kept = set(candidates.loc[~candidates.duplicated(subset=subset, keep=keep_arg)].index.tolist()) | set(work.loc[na_mask].index.tolist())
            else:
                kept = set(work.loc[~work.duplicated(subset=subset, keep=keep_arg)].index.tolist())
            out = out.iloc[[i for i in range(len(out)) if i in kept]].copy()
        elif kind == "coerce_numeric":
            _columns(out, step["columns"])
            on_error = step["on_error"]; strip_commas = step["strip_commas"]
            changed_rows = pd.Series(False, index=out.index)
            for column in step["columns"]:
                source = out[column]
                if pd.api.types.is_bool_dtype(source.dtype) or isinstance(source.dtype, pd.DatetimeTZDtype) or (hasattr(source.dtype, "kind") and source.dtype.kind == "M"):
                    _fail("coerce_numeric.dtype")
                parsed = []; saw_float = False
                for raw_val in source:
                    if pd.isna(raw_val):
                        parsed.append(pd.NA); continue
                    if isinstance(raw_val, (bool, date, datetime)) or type(raw_val).__name__ == "bool_":
                        _fail("coerce_numeric.dtype")
                    if isinstance(raw_val, Integral):
                        iv = int(raw_val)
                        if -(2**63) <= iv < 2**63:
                            parsed.append(iv)
                        elif on_error == "raise":
                            _fail("coerce_numeric.value")
                        else:
                            parsed.append(pd.NA)
                    elif isinstance(raw_val, Real):
                        fv = float(raw_val)
                        if not math.isfinite(fv):
                            if on_error == "raise": _fail("coerce_numeric.value")
                            parsed.append(pd.NA)
                        else:
                            saw_float = True; parsed.append(fv)
                    elif isinstance(raw_val, str):
                        s = raw_val.strip()
                        if not s:
                            parsed.append(pd.NA); continue
                        if not s.isascii() or "_" in s:
                            if on_error == "raise": _fail("coerce_numeric.value")
                            parsed.append(pd.NA); continue
                        if s.lower() in _NONFINITE_LITERALS:
                            if on_error == "raise": _fail("coerce_numeric.value")
                            parsed.append(pd.NA); continue
                        if strip_commas and "," in s:
                            if _THOUSANDS_RE.fullmatch(s):
                                s = s.replace(",", "")
                            else:
                                if on_error == "raise": _fail("coerce_numeric.value")
                                parsed.append(pd.NA); continue
                        if _INT_RE.fullmatch(s):
                            iv = int(s)
                            if -(2**63) <= iv < 2**63:
                                parsed.append(iv)
                            elif on_error == "raise":
                                _fail("coerce_numeric.value")
                            else:
                                parsed.append(pd.NA)
                        else:
                            try:
                                fv = float(s)
                            except ValueError:
                                if on_error == "raise": _fail("coerce_numeric.value")
                                parsed.append(pd.NA); continue
                            if not math.isfinite(fv):
                                if on_error == "raise": _fail("coerce_numeric.value")
                                parsed.append(pd.NA)
                            else:
                                saw_float = True; parsed.append(fv)
                    else:
                        _fail("coerce_numeric.dtype")
                has_non_na = any(v is not pd.NA for v in parsed)
                use_int = not saw_float and (pd.api.types.is_integer_dtype(source.dtype) or (has_non_na and not pd.api.types.is_float_dtype(source.dtype)))
                if use_int:
                    out[column] = pd.Series(parsed, index=out.index, dtype="Int64")
                else:
                    if any(isinstance(v, int) and abs(v) > _SAFE_INT for v in parsed):
                        _fail("coerce_numeric.precision")
                    out[column] = pd.Series([pd.NA if v is pd.NA else float(v) for v in parsed], index=out.index, dtype="Float64")
                diff_mask = []
                for old_v, new_v in zip(source, out[column]):
                    old_na, new_na = bool(pd.isna(old_v)), bool(pd.isna(new_v))
                    diff_mask.append((old_na != new_na) or (not new_na and (type(old_v) is str or old_v != new_v)))
                different = pd.Series(diff_mask, index=out.index, dtype=bool)
                count = int(different.sum()); changed["columns"][column] = count; changed["cells"] += count; changed_rows |= different
            changed["rows"] = int(changed_rows.sum())
        elif kind == "pad_code":
            _columns(out, step["columns"])
            width = step["width"]; fillchar = step["fillchar"]; side = step["side"]
            changed_rows = pd.Series(False, index=out.index)
            for column in step["columns"]:
                source = out[column]
                if pd.api.types.is_bool_dtype(source.dtype) or isinstance(source.dtype, pd.DatetimeTZDtype) or (hasattr(source.dtype, "kind") and source.dtype.kind == "M"):
                    _fail("pad_code.dtype")
                padded = []
                for raw_val in source:
                    if pd.isna(raw_val):
                        padded.append(pd.NA); continue
                    if isinstance(raw_val, (bool, date, datetime)) or type(raw_val).__name__ == "bool_":
                        _fail("pad_code.dtype")
                    if isinstance(raw_val, Integral):
                        iv = int(raw_val)
                        if iv < 0: _fail("pad_code.value")
                        token = str(iv)
                    elif isinstance(raw_val, Real):
                        fv = float(raw_val)
                        if not math.isfinite(fv) or fv < 0 or not fv.is_integer() or abs(fv) > _SAFE_INT:
                            _fail("pad_code.value")
                        token = str(int(fv))
                    elif isinstance(raw_val, str):
                        token = raw_val.strip()
                        if not token:
                            padded.append(pd.NA); continue
                    else:
                        _fail("pad_code.dtype")
                    padded.append(token.rjust(width, fillchar) if side == "left" else token.ljust(width, fillchar))
                out[column] = pd.Series(padded, index=out.index, dtype="string")
                diff_mask = []
                for old_v, new_v in zip(source, out[column]):
                    old_na, new_na = bool(pd.isna(old_v)), bool(pd.isna(new_v))
                    diff_mask.append((old_na != new_na) or (not new_na and (not isinstance(old_v, str) or old_v != new_v)))
                different = pd.Series(diff_mask, index=out.index, dtype=bool)
                count = int(different.sum()); changed["columns"][column] = count; changed["cells"] += count; changed_rows |= different
            changed["rows"] = int(changed_rows.sum())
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
                    if _observe is not None: _observe("cutoff", frame=out, column=column, by=step["by"], lower=lo, upper=hi)
                    out[column] = work.clip(lower=lo, upper=hi)
                different = (~(source.eq(out[column]) | (source.isna() & out[column].isna()))).fillna(True)
                count = int(different.sum()); changed["columns"][column] = count; changed["cells"] += count; changed_rows |= different
            changed["rows"] = int(changed_rows.sum())
    out = out.reset_index(drop=True); out.attrs = {}
    return (out, components), {"parameters": deepcopy(step), "before": before, "after": _fact(out, components), "changed": changed}


def prepare_managed_data(manifest_path, plan, *, _observe=None, _restore_step=None) -> dict:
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
            if _observe is not None: _observe("read", read=reads[-1], frame=frame, components=[component])
        steps = []
        for index, step in enumerate(plan["steps"]):
            refs = [step["left"], step["right"]] if step["kind"] == "merge" else [step["input"]]
            if _observe is not None: _observe("before", index=index, parameters=step, frames={ref: frames[ref] for ref in refs})
            restored = _restore_step(index, step, {ref: frames[ref] for ref in refs}) if _restore_step is not None else None
            frames[step["output"]], fact = restored if restored is not None else _step(step, frames, _observe)
            steps.append({"index": index, **fact})
            if _observe is not None: _observe("after", fact=steps[-1], frame=frames[step["output"]][0], components=frames[step["output"]][1])
        if _observe is not None: _observe("recheck")
        for file, expected in stamps.items():
            if _stat(file, expected is None) != expected: _fail("input.changed", "DATA_SNAPSHOT_UNSTABLE")
        data, components = frames[plan["data"]]
        return {"data": data, "components": components, "reads": reads, "steps": steps}
    except OSError as error:
        raise EngineError("DATA_SNAPSHOT_FAILED", "固定输入无法稳定读取；没有执行估计。", field="manifest.inputs") from error


def evaluate_quality_gate(
    frame,
    *,
    model_columns,
    numeric_columns=None,
    key_columns=None,
    start_rows=None,
    loss_threshold=0.5,
    acknowledge_sample_loss=False,
) -> dict:
    """确定性建模前数据质量门禁；不修改输入 DataFrame，不授予执行或科学认证。"""
    if type(frame) is not pd.DataFrame:
        _fail("qualityGate.frame")
    if type(acknowledge_sample_loss) is not bool:
        _fail("qualityGate.acknowledgeSampleLoss")
    if type(loss_threshold) not in (int, float) or not 0 < float(loss_threshold) < 1:
        _fail("qualityGate.lossThreshold")

    model_cols = list(dict.fromkeys(model_columns or []))
    numeric_cols = list(dict.fromkeys(numeric_columns or []))
    key_cols = list(dict.fromkeys(key_columns or []))
    final_rows = int(len(frame))
    present_model_cols = [c for c in model_cols if c in frame.columns]
    effective_rows = int(len(frame.dropna(subset=present_model_cols))) if (final_rows > 0 and present_model_cols) else final_rows
    source_rows = int(start_rows) if start_rows is not None else final_rows
    loss_fraction = max(0.0, (source_rows - effective_rows) / source_rows) if source_rows > 0 else 0.0

    checks = []
    warnings = []
    blockers = []

    # 1. non_zero_sample
    if final_rows == 0 or effective_rows == 0:
        msg = "清洗或完整样本筛选后剩余样本量为 0，无法继续估计。"
        checks.append({"code": "non_zero_sample", "status": "blocked", "message": msg, "details": {"finalRows": final_rows, "effectiveRows": effective_rows}})
        blockers.append(msg)
    else:
        checks.append({"code": "non_zero_sample", "status": "passed", "message": f"有效样本量 {effective_rows} 行。", "details": {"finalRows": final_rows, "effectiveRows": effective_rows}})

    # 2. model_columns_valid
    missing_cols = [c for c in model_cols if c not in frame.columns]
    bad_numeric = []
    bad_other = []
    for c in present_model_cols:
        s = frame[c]
        dtype = s.dtype
        all_missing = final_rows > 0 and int(s.isna().sum()) >= final_rows
        is_complex = pd.api.types.is_complex_dtype(dtype)
        is_num = pd.api.types.is_numeric_dtype(dtype) and not pd.api.types.is_bool_dtype(dtype) and not is_complex
        has_nonfinite = False
        if is_num:
            non_na = s.dropna()
            has_nonfinite = any(not math.isfinite(float(v)) for v in non_na)
        if c in numeric_cols:
            if not is_num or has_nonfinite or all_missing:
                bad_numeric.append(c)
        else:
            is_known_primitive = (
                is_num
                or pd.api.types.is_bool_dtype(dtype)
                or pd.api.types.is_datetime64_any_dtype(dtype)
                or isinstance(dtype, (pd.StringDtype, pd.DatetimeTZDtype))
            )
            has_invalid_object = False
            if not is_known_primitive and not is_complex:
                for val in s.dropna():
                    if isinstance(val, (bool, str, date, datetime, pd.Timestamp)) or type(val).__name__ == "bool_":
                        continue
                    if isinstance(val, Real):
                        if not math.isfinite(float(val)):
                            has_invalid_object = True
                            break
                        continue
                    has_invalid_object = True
                    break
            if is_complex or has_nonfinite or has_invalid_object or all_missing:
                bad_other.append(c)
    if missing_cols or bad_numeric or bad_other:
        msg = "模型变量列存在缺失列、非数值类型、非有限值或全缺失。"
        checks.append({"code": "model_columns_valid", "status": "blocked", "message": msg, "details": {"missingColumns": missing_cols, "invalidNumericColumns": bad_numeric, "invalidOtherColumns": bad_other}})
        blockers.append(msg)
    else:
        checks.append({"code": "model_columns_valid", "status": "passed", "message": "模型变量列类型与有限性检查通过。", "details": {"checkedColumns": model_cols}})

    # 3. key_uniqueness
    if key_cols:
        missing_keys = [c for c in key_cols if c not in frame.columns]
        if missing_keys:
            msg = f"声明的主键列缺失：{', '.join(missing_keys)}。"
            checks.append({"code": "key_uniqueness", "status": "blocked", "message": msg, "details": {"missingKeys": missing_keys, "nullKeyRows": 0, "duplicateRows": 0}})
            blockers.append(msg)
        else:
            key_df = frame[key_cols]
            null_rows = int(key_df.isna().any(axis=1).sum())
            dup_rows = int(key_df.duplicated(keep=False).sum())
            if null_rows > 0 or dup_rows > 0:
                msg = f"声明的主键（{' + '.join(key_cols)}）存在 {null_rows} 行缺失与 {dup_rows} 行重复。"
                checks.append({"code": "key_uniqueness", "status": "blocked", "message": msg, "details": {"declaredKeys": key_cols, "nullKeyRows": null_rows, "duplicateRows": dup_rows}})
                blockers.append(msg)
            else:
                checks.append({"code": "key_uniqueness", "status": "passed", "message": f"主键（{' + '.join(key_cols)}）唯一且无缺失。", "details": {"declaredKeys": key_cols, "nullKeyRows": 0, "duplicateRows": 0}})
    else:
        checks.append({"code": "key_uniqueness", "status": "passed", "message": "未声明实体/时间主键，跳过主键唯一性门禁。", "details": {"declaredKeys": []}})

    # 4. excessive_sample_loss
    if source_rows > 0 and loss_fraction > float(loss_threshold):
        pct = round(loss_fraction * 100, 2)
        if acknowledge_sample_loss:
            msg = f"清洗/筛选后样本损失达 {pct}%（{source_rows} -> {effective_rows}），已显式确认放行。"
            checks.append({"code": "excessive_sample_loss", "status": "warning", "message": msg, "details": {"sourceRows": source_rows, "effectiveRows": effective_rows, "lossFraction": round(loss_fraction, 6), "threshold": float(loss_threshold), "acknowledged": True}})
            warnings.append(msg)
        else:
            msg = f"清洗/筛选后样本损失达 {pct}%（{source_rows} -> {effective_rows}），超过阈值 {round(float(loss_threshold) * 100, 2)}%，须显式确认或调整计划。"
            checks.append({"code": "excessive_sample_loss", "status": "blocked", "message": msg, "details": {"sourceRows": source_rows, "effectiveRows": effective_rows, "lossFraction": round(loss_fraction, 6), "threshold": float(loss_threshold), "acknowledged": False}})
            blockers.append(msg)
    else:
        checks.append({"code": "excessive_sample_loss", "status": "passed", "message": "样本保留比例在阈值内。", "details": {"sourceRows": source_rows, "effectiveRows": effective_rows, "lossFraction": round(loss_fraction, 6), "threshold": float(loss_threshold)}})

    blocked = len(blockers) > 0
    status = "blocked" if blocked else ("warning" if warnings else "passed")
    return {
        "schema": "killstata_data_quality_gate",
        "version": 1,
        "status": status,
        "blocked": blocked,
        "acknowledged": bool(acknowledge_sample_loss and any(c["code"] == "excessive_sample_loss" and c["status"] == "warning" for c in checks)),
        "sourceRows": source_rows,
        "finalRows": final_rows,
        "effectiveRows": effective_rows,
        "lossFraction": round(loss_fraction, 6),
        "threshold": float(loss_threshold),
        "declaredKeys": key_cols,
        "checks": checks,
        "warnings": warnings,
        "blockers": blockers,
    }


def enforce_quality_gate(frame, **kwargs) -> dict:
    summary = evaluate_quality_gate(frame, **kwargs)
    if summary["blocked"]:
        raise EngineError("INVALID_ARGUMENT", summary["blockers"][0], field="qualityGate", details={"qualityGate": summary})
    return summary


def check_composite_key_uniqueness(manifest_path, plan, key_columns) -> dict:
    """用固定快照重算候选数据并核对组合主键唯一性；不执行估计，不授予批准。"""
    key_cols = _names(key_columns, "compositeKey.columns", 1, 30)
    prepared = prepare_managed_data(manifest_path, plan)
    frame = prepared["data"]
    missing_keys = [c for c in key_cols if c not in frame.columns]
    if missing_keys:
        null_rows, dup_rows, unique = 0, 0, False
    else:
        key_df = frame[key_cols]
        null_rows = int(key_df.isna().any(axis=1).sum())
        dup_rows = int(key_df.duplicated(keep=False).sum())
        unique = null_rows == 0 and dup_rows == 0
    return {
        "schema": "killstata_composite_key_check",
        "version": 1,
        "columns": key_cols,
        "rows": int(len(frame)),
        "nullKeyRows": null_rows,
        "duplicateRows": dup_rows,
        "missingKeys": missing_keys,
        "unique": unique,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--execution", required=True)
    parser.add_argument("--keys", required=True)
    args = parser.parse_args(argv)
    try:
        exec_path = Path(args.execution)
        _text(str(exec_path), "execution.path", 8192)
        if not exec_path.is_absolute() or ".." in exec_path.parts or "\\" in str(exec_path):
            _fail("execution.path")
        _, raw_exec = _bytes(exec_path, True)
        exec_doc = _json(raw_exec)
        if type(exec_doc) is not dict or type(exec_doc.get("spec")) is not dict or "execution" not in exec_doc["spec"]:
            _fail("execution.spec")
        keys = _json(args.keys.encode("utf-8"))
        result = check_composite_key_uniqueness(args.manifest, exec_doc["spec"]["execution"], keys)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (EngineError, OSError) as error:
        if not isinstance(error, EngineError):
            error = EngineError("INVALID_ARGUMENT", "无法完成受管数据组合主键检查。", field="compositeKey")
        print(json.dumps(error.as_dict(), ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
