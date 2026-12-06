"""独立复算的有界同字节样本封包；只核机械绑定，不授来源认证。"""
from __future__ import annotations

from copy import deepcopy
from datetime import date, datetime, time
import hashlib
import json
import math
import re
import struct
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from .data_changes import _cell, _preview_hash, _preview_state, fingerprint_frame
from .errors import EngineError
from .managed_data import _plan
from .managed_fit import _specification, _version_at_least
from .managed_lineage import fingerprint_lineage
from .research_identity import _canonical_json, _frame
from .result_schema import read_result_bytes

MAX_SAMPLE_BYTES = 64 * 1024 * 1024
_SHA = r"[a-f0-9]{64}"
_UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
_FIT = "library library_version entrypoint parameters physical_count statistical_nobs term_map dropped_terms has_intercept".split()
_SOURCE = "workspaceId threadId turnId runId specId specRevision codeSHA256 resultSHA256 specSHA256".split()
_PACKET = "schema version source spec specDocument fit preparedProof sampleProof components columns".split()
ORACLE_METHODS = ("did_static", "did2s", "iv_2sls", "iv_test", "rdd_sharp", "psm_matching", "free_ols")
_ORACLE_SOURCE = "workspaceId threadId runId specId inputSHA256 resultSHA256 specSHA256".split()
_ORACLE_PACKET = "schema version method source spec specDocument lineageVerified sampleProof components columns".split()


def _need(condition, field):
    if not condition:
        raise EngineError("INVALID_ARGUMENT", "独立复算样本或原运行绑定无效；未执行拟合。", field=field)


def _exact(value, fields, field):
    _need(type(value) is dict and set(value) == set(fields), field)
    return value


def _same(a, b):
    return _canonical_json(a) == _canonical_json(b)


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _integer(value, minimum=0):
    return type(value) is int and minimum <= value <= 2**53-1


def _text(value, maximum=128):
    if type(value) is not str or not value or any(ord(c) < 32 or ord(c) == 127 for c in value):
        return False
    try:
        return len(value.encode("utf-8")) <= maximum
    except UnicodeError:
        return False


def _json(raw):
    _need(type(raw) is bytes and 0 < len(raw) <= MAX_SAMPLE_BYTES, "sample.bytes")
    def pairs(items):
        result = {}
        for key, value in items:
            _need(key not in result, "sample.duplicate_key"); result[key] = value
        return result
    def number(token):
        value = float(token); _need(math.isfinite(value), "sample.number"); return value
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_float=number,
                           parse_constant=lambda _: _need(False, "sample.number"))
        _canonical_json(value)
        return value
    except (UnicodeError, ValueError, TypeError, RecursionError, OverflowError) as error:
        raise EngineError("INVALID_ARGUMENT", "样本封包须为严格有限UTF-8 JSON。", field="sample") from error


def _source(value, record, spec):
    _exact(value, _SOURCE, "source")
    for key in ("workspaceId", "threadId", "runId"):
        _need(type(value[key]) is str and re.fullmatch(_UUID, value[key]) is not None, "source."+key)
    _need(_text(value["turnId"]) and type(value["specId"]) is str and re.fullmatch(r"[a-f0-9]{16}", value["specId"]) is not None
          and type(value["specRevision"]) is int and value["specRevision"] == 1, "source.identity")
    for key in ("codeSHA256", "resultSHA256", "specSHA256"):
        _need(type(value[key]) is str and re.fullmatch(_SHA, value[key]) is not None, "source."+key)
    identity = record["identity"]
    _need(identity["run_id"] == value["runId"] and identity["spec_id"] == value["specId"]
          and identity["spec_revision"] == value["specRevision"] and identity["code_sha256"] == value["codeSHA256"], "source.result_identity")
    _need(value["specSHA256"] == _sha(_canonical_json(spec)), "source.specSHA256")


def _roles(spec):
    roles, model = _specification(spec)
    _plan(spec["execution"])
    if model["weights"] is not None or len(roles["fixedEffects"]) > 2:
        raise EngineError("VERIFICATION_NOT_APPLICABLE", "首版独立复算仅支持无权重OLS和至多两组固定效应。", field="spec.execution.model")
    return roles, model


def _fit(value, spec, record):
    _exact(value, _FIT, "fit")
    roles, model = _roles(spec)
    _need(value["library"] == record["library"] == "pyfixest" and value["library_version"] == record["library_version"]
          and _version_at_least(value["library_version"], (0, 60, 0))
          and value["entrypoint"] == "fit_managed_feols", "fit.library")
    _need(_same(value["parameters"], {**roles, "model": model}), "fit.parameters")
    _need(_integer(value["physical_count"], 1) and _integer(value["statistical_nobs"], 1)
          and value["physical_count"] == value["statistical_nobs"] == record["nobs"], "fit.counts")
    referenced = list(dict.fromkeys([roles["dependent"], *roles["explanatory"], *roles["controls"], *roles["fixedEffects"], *roles["clusterBy"]]))
    aliases = {name: f"ksv{i}" for i, name in enumerate(referenced)}
    allowed = {aliases[name]: name for name in roles["explanatory"]+roles["controls"]}
    if model["intercept"] and not roles["fixedEffects"]:
        allowed = {"Intercept": None, **allowed}
    terms, kept = [], []
    for key in ("term_map", "dropped_terms"):
        _need(type(value[key]) is list, "fit."+key)
        for item in value[key]:
            _exact(item, ("term", "column"), "fit."+key)
            _need(type(item["term"]) is str and item["term"] in allowed and item["column"] == allowed[item["term"]], "fit."+key)
            terms.append(item["term"])
            if key == "term_map": kept.append("Intercept" if item["column"] is None else json.dumps(item["column"], ensure_ascii=False))
    _need(len(terms) == len(set(terms)) and set(terms) == set(allowed), "fit.term_coverage")
    _need(type(value["has_intercept"]) is bool and value["has_intercept"] == any(t["term"] == "Intercept" for t in value["term_map"]), "fit.has_intercept")
    _need(kept == record["coefficients"]["names"] == record["vcov"]["names"], "fit.result_terms")
    _need(record["dependent"] == roles["dependent"] and record["fixed_effects"] == roles["fixedEffects"]
          and record["clusters"]["variables"] == roles["clusterBy"], "fit.result_roles")
    try:
        declared = json.loads(record["spec"])
    except (ValueError, TypeError) as error:
        raise EngineError("INVALID_ARGUMENT", "原结果规格无法核对。", field="result.spec") from error
    _need(_same(declared, {k: spec[k] for k in ("dependent", "explanatory", "controls", "fixedEffects", "clusterBy")}), "fit.result_spec")
    return roles, model, referenced


def _model_frame(frame, components, fit, spec, record):
    _frame(frame, "sample")
    roles, _, referenced = _fit(fit, spec, record)
    lineage = fingerprint_lineage(frame, components=components)
    identities = [c[0] for c in components]
    _need(not set(identities) & set(referenced), "sample.roles")
    names = set(referenced + identities)
    _need(set(frame.columns) == names and len(frame) == fit["physical_count"], "sample.columns")
    for name in [roles["dependent"], *roles["explanatory"], *roles["controls"]]:
        series = frame[name]
        _need(pd.api.types.is_numeric_dtype(series.dtype) and not pd.api.types.is_bool_dtype(series.dtype)
              and not pd.api.types.is_complex_dtype(series.dtype), "sample.numeric")
        _need(not series.isna().any() and bool(np.isfinite(series.to_numpy(dtype=np.float64)).all()), "sample.numeric")
    for name in [*roles["fixedEffects"], *roles["clusterBy"]]:
        _need(not frame[name].isna().any(), "sample.factor")
    sample = record["analysis_sample"]
    _need(sample["count"] == len(frame) and sample["identity_columns"] == identities
          and sample["ordered_hash"] == lineage["ordered_hash"] and sample["set_hash"] == lineage["set_hash"]
          and sample["source_refs"] == list(dict.fromkeys(c[1] for c in components)), "sample.result_identity")
    return lineage


def _decode(cell):
    _need(type(cell) is list and len(cell) > 0 and type(cell[0]) is str, "columns.cell")
    tag = cell[0]
    if tag in ("none", "pd.NA", "pd.NaT"):
        _need(len(cell) == 1, "columns.cell"); return {"none": None, "pd.NA": pd.NA, "pd.NaT": pd.NaT}[tag]
    if tag in ("str", "bool"):
        _need(len(cell) == 2 and type(cell[1]) is (str if tag == "str" else bool), "columns.cell")
        return cell[1]
    if tag == "int64":
        _need(len(cell) == 2 and type(cell[1]) is str and re.fullmatch(r"0|-?[1-9][0-9]{0,18}", cell[1]) is not None, "columns.int64")
        value = int(cell[1]); _need(-(2**63) <= value < 2**63, "columns.int64"); return value
    if tag == "float64":
        _need(len(cell) == 3 and cell[1] in ("finite", "nan", "+inf", "-inf") and type(cell[2]) is str
              and re.fullmatch(r"[0-9a-f]{16}", cell[2]) is not None, "columns.float64")
        value = struct.unpack(">d", bytes.fromhex(cell[2]))[0]
        _need(_cell(value, "columns.float64") == cell, "columns.float64"); return value
    if tag in ("Timestamp", "datetime", "date", "time"):
        _need(len(cell) == 4 and type(cell[1]) is str and (cell[2] is None or type(cell[2]) is str)
              and type(cell[3]) is int and cell[3] in (0, 1), "columns.date")
        if tag == "Timestamp": value = pd.Timestamp(cell[1])
        else: value = {"datetime": datetime, "date": date, "time": time}[tag].fromisoformat(cell[1])
        zone = cell[2]
        if zone is not None and str(getattr(value, "tzinfo", None)) != zone:
            _need(not zone.startswith("/") and all(part not in ("", ".", "..") for part in zone.split("/"))
                  and re.fullmatch(r"[A-Za-z0-9_+./-]{1,128}", zone) is not None, "columns.timezone")
            tz = ZoneInfo(zone)
            if tag == "Timestamp": value = value.tz_localize(tz) if value.tzinfo is None else value.tz_convert(tz)
            elif tag == "datetime": value = value.replace(tzinfo=tz) if value.tzinfo is None else value.astimezone(tz)
            elif tag == "time": value = value.replace(tzinfo=tz)
        if tag in ("datetime", "time"): value = value.replace(fold=cell[3])
        elif tag == "Timestamp" and value.fold != cell[3]: value = value.replace(fold=cell[3])
        _need(_cell(value, "columns.date") == cell, "columns.date"); return value
    _need(False, "columns.cell_tag")


def _dtype(value):
    if type(value) is not str: return False
    if value in ("object", "str", "string", "bool", "boolean", "int64", "Int64", "float64", "Float64"): return True
    match = re.fullmatch(r"datetime64\[(?:s|ms|us|ns)(?:, ([A-Za-z0-9_+:/.-]+))?\]",value)
    if match is None: return False
    zone = match[1]
    return zone is None or (not zone.startswith("/") and all(p not in ("", ".", "..") for p in zone.split("/"))
                           and (":" not in zone or re.fullmatch(r"UTC[+-](?:[01][0-9]|2[0-3]):[0-5][0-9]",zone) is not None))


def _proof(value, components):
    _exact(value, ("schema", "version", "rows", "columns", "contentHash", "lineage"), "sample.proof")
    _need(value["schema"] == "killstata_frame_proof" and type(value["version"]) is int and value["version"] == 1
          and _integer(value["rows"], 1) and type(value["contentHash"]) is str and re.fullmatch(_SHA, value["contentHash"]) is not None, "sample.proof")
    _need(type(value["columns"]) is list and 0 < len(value["columns"]) <= 10000, "sample.proof.columns")
    names = []
    for column in value["columns"]:
        _exact(column, ("name", "dtype"), "sample.proof.columns")
        _need(_text(column["name"], 256) and _dtype(column["dtype"]), "sample.proof.columns")
        names.append(column["name"])
    _need(len(names) == len(set(names)), "sample.proof.columns")
    lineage = _exact(value["lineage"], ("schema", "version", "components", "physical_count", "missing_counts", "ordered_hash", "set_hash", "row_ids"), "sample.lineage")
    _need(lineage["schema"] == "killstata_lineage_fingerprint" and type(lineage["version"]) is int and lineage["version"] == 1
          and lineage["physical_count"] == value["rows"] and _integer(lineage["physical_count"], 1), "sample.lineage")
    _need(type(components) is list and 0 < len(components) <= 10, "sample.components")
    declared = []
    for c in components:
        _need(type(c) is list and len(c) == 3 and _text(c[0], 256) and _text(c[1], 1024)
              and type(c[2]) is str and re.fullmatch(_SHA,c[2]) is not None, "sample.components")
        declared.append({"column":c[0],"source_ref":c[1],"namespace":c[2]})
    _need(_same(declared,lineage["components"]) and len({c[0] for c in components}) == len(components)
          and all(c[0] in names for c in components), "sample.lineage.components")
    _need(type(lineage["missing_counts"]) is list and len(lineage["missing_counts"]) == len(components)
          and all(_integer(v) and v <= value["rows"] for v in lineage["missing_counts"]), "sample.lineage.missing")
    _need(type(lineage["row_ids"]) is list and len(lineage["row_ids"]) == value["rows"]
          and all(type(v) is str and re.fullmatch(r"lineage:v1:[a-f0-9]{64}",v) is not None for v in lineage["row_ids"])
          and len(set(lineage["row_ids"])) == value["rows"], "sample.lineage.rows")
    for key in ("ordered_hash","set_hash"):
        _need(type(lineage[key]) is str and re.fullmatch(_SHA,lineage[key]) is not None,"sample.lineage.hash")


def _decode_frame(columns, count):
    _need(type(columns) is list and 0 < len(columns) <= 512, "columns")
    frame = pd.DataFrame(index=range(count)); seen = set()
    for column in columns:
        _exact(column, ("name", "dtype", "values"), "columns")
        name, dtype, cells = column["name"], column["dtype"], column["values"]
        _need(_text(name, 256) and name not in seen and type(dtype) is str, "columns.name"); seen.add(name)
        _need(type(cells) is list and len(cells) == count, "columns.values")
        # 固定pandas基础dtype，不接受任意扩展dtype工厂或对象实例。
        _need(_dtype(dtype), "columns.dtype")
        values = [_decode(cell) for cell in cells]
        series = pd.Series(values, dtype=dtype, name=name)
        _need(str(series.dtype) == dtype and [_cell(value, "columns.values") for value in series] == cells, "columns.roundtrip")
        frame[name] = series
    return frame


def _prepared_units(prepared, execution):
    units_by_frame = {read["name"]: {"status": "unknown", "count": None, "keys": None} for read in execution["reads"]}
    steps = prepared["steps"]
    _need(type(steps) is list and len(steps) == len(execution["steps"]), "prepared.steps")
    for index, (step_fact, step_spec) in enumerate(zip(steps, execution["steps"])):
        _need(type(step_fact) is dict and step_fact.get("index") == index
              and _same(step_fact.get("parameters"), step_spec), "prepared.steps")
        kind = step_spec["kind"]
        if kind == "unit":
            changed = step_fact.get("changed")
            _need(type(changed) is dict and _integer(changed.get("cells")), "prepared.steps")
            prior = units_by_frame[step_spec["input"]]
            prior_count = prior["count"] if prior["status"] == "changed" else 0
            prior_keys = prior["keys"] if prior["status"] == "changed" else []
            after_units = {
                "status": "changed",
                "count": prior_count + changed["cells"],
                "keys": list(dict.fromkeys([*prior_keys, step_spec["column"]])),
            }
        elif kind == "merge":
            refs = list(dict.fromkeys([step_spec["left"], step_spec["right"]]))
            priors = [units_by_frame[r] for r in refs]
            if all(p["status"] == "unknown" for p in priors):
                after_units = {"status": "unknown", "count": None, "keys": None}
            else:
                after_units = {
                    "status": "changed",
                    "count": sum(p["count"] for p in priors if p["status"] == "changed"),
                    "keys": list(dict.fromkeys(k for p in priors if p["status"] == "changed" for k in p["keys"])),
                }
        else:
            after_units = deepcopy(units_by_frame[step_spec["input"]])
        units_by_frame[step_spec["output"]] = after_units
    return units_by_frame[execution["data"]]


def freeze_verification_sample(prepared, preview, observations, result_raw, spec) -> bytes:
    """冻结原实际行；调用者仍须先核私有completed与原固定输入/代码。"""
    try:
        _exact(prepared, ("data", "components", "reads", "steps"), "prepared")
        _exact(observations, ("schema","version","workspaceId","threadId","turnId","runId","specId","specRevision","codeSHA256","reads","steps","fit","result","preview"), "observations")
        _need(type(observations) is dict and observations.get("schema") == "killstata_managed_execution_observations"
              and type(observations.get("version")) is int and observations["version"] == 2, "observations")
        _canonical_json(observations); _canonical_json(preview)
        doc = read_result_bytes(result_raw); _need(doc.schema_version == 2, "result.version"); record = doc.data
        roles, _ = _roles(spec)
        _exact(preview, ("schema","version","status","algorithmVersion","plan","planHash","implementation","reads","steps","final","error"), "preview")
        _need(type(preview) is dict and preview.get("schema") == "killstata_data_change_preview" and type(preview.get("version")) is int and preview["version"] == 1
              and preview.get("status") == "ready" and preview.get("error") is None and _same(preview.get("plan"), spec["execution"]), "preview")
        _need(type(preview["algorithmVersion"]) is int and preview["algorithmVersion"] == 1
              and preview["planHash"] == _preview_hash("plan", spec["execution"]), "preview.planHash")
        _need(_same(preview["final"], _preview_state(prepared["data"], prepared["components"], units=_prepared_units(prepared, spec["execution"]))), "preview.final")
        original_preview = (json.dumps(preview, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2)+"\n").encode()
        _need(observations["preview"] == {"path": "data.preview.observed.json", "sha256": _sha(original_preview), "bytes": len(original_preview)}, "preview.bytes")
        _need(_same(prepared["reads"], observations["reads"]) and _same(prepared["steps"], observations["steps"]), "prepared.observations")
        _need(_same([{k: v for k,v in r.items() if k != "state"} for r in preview["reads"]], prepared["reads"]), "preview.reads")
        fit = observations["fit"]
        _exact(fit, [*_FIT, "schema","version","input","expected","actual","input_mapping","used_mapping","expected_positions","used_positions","dropped_positions","column_map","extracted","inference"], "fit")
        _need(type(fit) is dict and fit.get("schema") == "killstata_managed_fit_observations" and type(fit.get("version")) is int and fit["version"] == 1, "fit")
        selected_fit = {key: deepcopy(fit[key]) for key in _FIT}
        _, _, referenced = _fit(selected_fit, spec, record)
        frame = prepared["data"]; components = prepared["components"]; _frame(frame, "prepared.data")
        full = fingerprint_lineage(frame, components=components)
        _need(_same(fit["input"], full), "fit.input")
        identities = [c[0] for c in components]
        mapping = [[None if value is None or value is pd.NA else value for value in values]
                   for values in frame[identities].itertuples(index=False, name=None)]
        _need(_same(mapping, fit["input_mapping"]), "fit.input_mapping")
        positions = fit["used_positions"]
        position_set = set(positions) if type(positions) is list and all(type(i) is int for i in positions) else set()
        _need(type(positions) is list and len(positions) == fit["physical_count"] and all(type(i) is int and 0 <= i < len(frame) for i in positions)
              and len(positions) == len(position_set) and positions == fit["expected_positions"], "fit.used_positions")
        _need(fit["dropped_positions"] == [i for i in range(len(frame)) if i not in position_set], "fit.dropped_positions")
        used = frame.iloc[positions]
        actual = fingerprint_lineage(used, components=components)
        _need(_same(actual, fit["actual"]) and _same(actual, fit["expected"]) and _same([mapping[i] for i in positions], fit["used_mapping"]), "fit.used_mapping")
        originals = list(dict.fromkeys(referenced + identities))
        _need(_same(fit["column_map"], [{"original": c, "internal": f"ksv{i}"} for i,c in enumerate(originals)]), "fit.column_map")
        selected = used[[c for c in frame.columns if c in set(originals)]].reset_index(drop=True).copy()
        _model_frame(selected, components, selected_fit, spec, record)
        _need(_same(fit["inference"], record["inference"]), "fit.inference")
        _need(observations["result"] == {"path": "model.result.json", "sha256": doc.content_sha256, "bytes": len(result_raw)}, "result.bytes")
        source = {k: observations[k] for k in ("workspaceId", "threadId", "turnId", "runId", "specId", "specRevision", "codeSHA256")}
        source.update(resultSHA256=doc.content_sha256, specSHA256=_sha(_canonical_json(spec)))
        _source(source, record, spec)
        inputs = [{"source_ref": r["name"], "content_sha256": r["receipt"]["sha256"], "read_sha256": r["receipt"]["rowIdentity"]["readSha256"]} for r in prepared["reads"]]
        _need(_same(inputs, record["identity"]["inputs"]), "source.inputs")
        namespaces = {r["name"]: r["receipt"]["rowIdentity"]["namespace"] for r in prepared["reads"]}
        _need(all(namespaces.get(c[1]) == c[2] for c in components), "source.namespaces")
        packet = {"schema": "killstata_verification_sample", "version": 1, "source": source, "spec": deepcopy(spec), "specDocument": _canonical_json(spec).decode(),
                  "fit": selected_fit, "preparedProof": preview["final"]["proof"], "sampleProof": fingerprint_frame(selected, components=components),
                  "components": [list(c) for c in components], "columns": [{"name": c, "dtype": str(selected[c].dtype), "values": [_cell(v, "sample."+c) for v in selected[c]]} for c in selected.columns]}
        raw = _canonical_json(packet)+b"\n"; _need(len(raw) <= MAX_SAMPLE_BYTES, "sample.bytes")
        read_verification_sample(raw, result_raw, expected_sha256=_sha(raw))
        return raw
    except EngineError:
        raise
    except (ValueError, TypeError, KeyError, UnicodeError, OverflowError, RecursionError, AttributeError) as error:
        raise EngineError("INVALID_ARGUMENT", "原运行或样本封包无法完整核对；未执行拟合。", field="sample") from error


def read_verification_sample(raw, result_raw, *, expected_sha256):
    """同bytes重建并校验；expected SHA须由上层可信回执提供。"""
    try:
        _need(type(expected_sha256) is str and re.fullmatch(_SHA, expected_sha256) is not None, "sample.expected_sha256")
        _need(type(raw) is bytes and 0 < len(raw) <= MAX_SAMPLE_BYTES and _sha(raw) == expected_sha256, "sample.sha256")
        packet = _exact(_json(raw), _PACKET, "sample")
        _need(packet["schema"] == "killstata_verification_sample" and type(packet["version"]) is int and packet["version"] == 1, "sample.version")
        doc = read_result_bytes(result_raw); _need(doc.schema_version == 2, "result.version")
        spec = packet["spec"]; _roles(spec)
        _need(type(packet["specDocument"]) is str and packet["specDocument"] == _canonical_json(spec).decode(), "sample.specDocument")
        _source(packet["source"], doc.data, spec)
        _need(packet["source"]["resultSHA256"] == doc.content_sha256, "sample.resultSHA256")
        _fit(packet["fit"], spec, doc.data)
        count = packet["fit"]["physical_count"]
        components = packet["components"]
        _proof(packet["sampleProof"], components)
        _proof(packet["preparedProof"], components)
        _need(packet["sampleProof"]["rows"] == count and count <= len(raw), "sample.count")
        frame = _decode_frame(packet["columns"], count)
        _model_frame(frame, components, packet["fit"], spec, doc.data)
        _need(_same(packet["sampleProof"], fingerprint_frame(frame, components=components)), "sample.proof")
        prepared = packet["preparedProof"]
        _need(prepared["rows"] >= count and set(packet["sampleProof"]["lineage"]["row_ids"]).issubset(prepared["lineage"]["row_ids"]), "sample.preparedProof")
        _need([c for c in prepared["columns"] if c.get("name") in set(frame.columns)] == packet["sampleProof"]["columns"], "sample.preparedColumns")
        return frame, packet
    except EngineError:
        raise
    except (ValueError, TypeError, KeyError, UnicodeError, OverflowError, RecursionError, AttributeError) as error:
        raise EngineError("INVALID_ARGUMENT", "样本封包无法安全读回；未执行拟合。", field="sample") from error


def _oracle_source(value, result_raw, spec):
    _exact(value, _ORACLE_SOURCE, "source")
    for key in ("workspaceId", "threadId", "runId"):
        _need(type(value[key]) is str and re.fullmatch(_UUID, value[key]) is not None, "source." + key)
    _need(type(value["specId"]) is str and re.fullmatch(r"[a-f0-9]{16}", value["specId"]) is not None, "source.specId")
    for key in ("inputSHA256", "resultSHA256", "specSHA256"):
        _need(type(value[key]) is str and re.fullmatch(_SHA, value[key]) is not None, "source." + key)
    _need(value["resultSHA256"] == _sha(result_raw), "source.resultSHA256")
    _need(value["specSHA256"] == _sha(_canonical_json(spec)), "source.specSHA256")


def _normalize_oracle_frame(frame: pd.DataFrame) -> pd.DataFrame:
    _frame(frame, "oracle.data")
    private = frame.copy(deep=True).reset_index(drop=True)
    for col in private.columns:
        dtype = private[col].dtype
        if isinstance(dtype, pd.CategoricalDtype):
            private[col] = private[col].astype("object")
        elif pd.api.types.is_integer_dtype(dtype) and not pd.api.types.is_bool_dtype(dtype):
            if str(dtype) not in ("int64", "Int64"):
                if pd.api.types.is_unsigned_integer_dtype(dtype):
                    non_na = private[col].dropna()
                    if len(non_na) and int(non_na.max()) > 2**63 - 1:
                        _need(False, "sample.int64")
                private[col] = private[col].astype("Int64" if private[col].isna().any() else "int64")
        elif pd.api.types.is_float_dtype(dtype) and str(dtype) not in ("float64", "Float64"):
            private[col] = private[col].astype("float64")
    return private


def freeze_oracle_sample(
    frame: pd.DataFrame,
    *,
    method: str,
    spec: dict,
    result_raw: bytes,
    source_meta: dict,
    components: list | tuple | None = None,
) -> bytes:
    """冻结运行时统计Oracle的通用样本封包 (killstata_oracle_sample v1)。"""
    try:
        _need(type(method) is str and method in ORACLE_METHODS, "method")
        _need(type(spec) is dict, "spec")
        _need(type(result_raw) is bytes and 0 < len(result_raw) <= MAX_SAMPLE_BYTES, "result")
        _json(result_raw)
        if method == "free_ols":
            doc = read_result_bytes(result_raw)
            _need(doc.schema_version == 2, "result.version")
        private = _normalize_oracle_frame(frame)
        _need(0 < len(private.columns) <= 512, "columns")
        spec_doc = _canonical_json(spec).decode()
        source = {
            "workspaceId": source_meta["workspaceId"],
            "threadId": source_meta["threadId"],
            "runId": source_meta["runId"],
            "specId": source_meta["specId"],
            "inputSHA256": source_meta["inputSHA256"],
            "resultSHA256": _sha(result_raw),
            "specSHA256": _sha(spec_doc.encode("utf-8")),
        }
        _oracle_source(source, result_raw, spec)
        if components:
            lineage_verified = True
            comp_list = [list(c) for c in components]
        else:
            lineage_verified = False
            row_col = "__ks_oracle_row"
            while row_col in private.columns:
                row_col += "_"
            _need(len(private.columns) + 1 <= 512, "columns")
            private[row_col] = pd.Series(
                [f"row:v2:{source['inputSHA256']}:{i + 1}" for i in range(len(private))],
                dtype="string",
            )
            comp_list = [[row_col, "oracle_input", source["inputSHA256"]]]
        proof = fingerprint_frame(private, components=comp_list)
        packet = {
            "schema": "killstata_oracle_sample",
            "version": 1,
            "method": method,
            "source": source,
            "spec": deepcopy(spec),
            "specDocument": spec_doc,
            "lineageVerified": lineage_verified,
            "sampleProof": proof,
            "components": comp_list,
            "columns": [
                {"name": c, "dtype": str(private[c].dtype), "values": [_cell(v, "sample." + c) for v in private[c]]}
                for c in private.columns
            ],
        }
        raw = _canonical_json(packet) + b"\n"
        _need(len(raw) <= MAX_SAMPLE_BYTES, "sample.bytes")
        read_oracle_sample(raw, result_raw, expected_sha256=_sha(raw))
        return raw
    except EngineError:
        raise
    except (ValueError, TypeError, KeyError, UnicodeError, OverflowError, RecursionError, AttributeError) as error:
        raise EngineError("INVALID_ARGUMENT", "Oracle样本封包无法安全构建。", field="sample") from error


def read_oracle_sample(raw: bytes, result_raw: bytes, *, expected_sha256: str):
    """读取并严格校验 killstata_oracle_sample v1 封包。"""
    try:
        _need(type(expected_sha256) is str and re.fullmatch(_SHA, expected_sha256) is not None, "sample.expected_sha256")
        _need(type(raw) is bytes and 0 < len(raw) <= MAX_SAMPLE_BYTES and _sha(raw) == expected_sha256, "sample.sha256")
        _need(type(result_raw) is bytes and 0 < len(result_raw) <= MAX_SAMPLE_BYTES, "result.bytes")
        packet = _exact(_json(raw), _ORACLE_PACKET, "sample")
        _need(packet["schema"] == "killstata_oracle_sample" and type(packet["version"]) is int and packet["version"] == 1, "sample.version")
        _need(type(packet["method"]) is str and packet["method"] in ORACLE_METHODS, "sample.method")
        _need(type(packet["lineageVerified"]) is bool, "sample.lineageVerified")
        _need(type(packet["spec"]) is dict and type(packet["specDocument"]) is str
              and packet["specDocument"] == _canonical_json(packet["spec"]).decode(), "sample.specDocument")
        if packet["method"] == "free_ols":
            doc = read_result_bytes(result_raw)
            _need(doc.schema_version == 2, "result.version")
        else:
            _json(result_raw)
        _oracle_source(packet["source"], result_raw, packet["spec"])
        components = packet["components"]
        _proof(packet["sampleProof"], components)
        count = packet["sampleProof"]["rows"]
        _need(_integer(count, 1) and count <= len(raw), "sample.count")
        frame = _decode_frame(packet["columns"], count)
        _need(_same(packet["sampleProof"], fingerprint_frame(frame, components=components)), "sample.proof")
        return frame, packet
    except EngineError:
        raise
    except (ValueError, TypeError, KeyError, UnicodeError, OverflowError, RecursionError, AttributeError) as error:
        raise EngineError("INVALID_ARGUMENT", "Oracle样本封包无法安全读回。", field="sample") from error
