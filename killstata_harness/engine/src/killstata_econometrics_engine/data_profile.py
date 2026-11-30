"""从本次真实读取生成有范围的确定性统计；不认证来源，不决定单位、实体或处理。

画像缓存只省统计，每次仍由原 reader 完整解析稳定源。确认状态不入内容缓存，
只从本次 owned receipt 投影；CSV 默认 NA 口径完整保留在 effectiveReadSpec。
"""
from __future__ import annotations

import copy
import datetime as dt
import hashlib
import json
import math
import os
import re
import sys
import tempfile
import warnings
from collections import Counter
from importlib import metadata
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .errors import EngineError
from .research_identity import make_read_identity
from .tables import EXCEL_FORMATS, read_table

PROFILER_VERSION = "2.0.0"
_SAFE_INTEGER = 2**53 - 1
_SECTIONS = ("columns", "keyCandidates", "timeCoverage", "suspicions")
_SUSPICION_CODES = (
    "mixed_reporting_dates",
    "possible_mixed_scale",
    "numeric_sentinel_codes",
    "extreme_outliers",
    "panel_time_gap",
    "constant_or_near_constant",
    "entity_id_drift",
)
_SENTINEL_CODES = (-9999, -999, 9999, 99999)
_DIAGNOSTICS = ("naMarkers", "textNumbers", "trimmedWhitespace", "numericCellsAsText", "unparsed", "precisionPreservedAsText")
_TIME_NAMES = {"year", "date", "time", "period", "accper", "report_date", "reporting_date", "年份", "年度", "年", "日期", "报告期", "统计截止日期"}
_UNIT_LITERAL = re.compile(r"万元|亿元|千元|人民币|美元|百分比|[%％]|(?:^|[_（(])元(?:$|[_)）])")


def _invalid(field: str, message: str = "画像参数类型、值或限额不符合要求。") -> EngineError:
    return EngineError("INVALID_ARGUMENT", message, field=field)


def _text(value: Any, field: str, limit: int = 256, *, empty: bool = False) -> str:
    if type(value) is not str or (not value and not empty) or "\0" in value:
        raise _invalid(field)
    try:
        if len(value.encode("utf-8")) > limit:
            raise _invalid(field)
    except UnicodeEncodeError as error:
        raise _invalid(field) from error
    return value


def _names(value: Any, field: str, limit: int, *, empty_values: bool = False) -> list[str]:
    if type(value) is not list or len(value) > limit:
        raise _invalid(field)
    result = [_text(v, field, empty=empty_values) for v in value]
    if len(set(result)) != len(result):
        raise _invalid(field)
    return result


def _options(value: Any) -> dict:
    if value is None:
        return {}
    allowed = {"sheet", "header_rows", "name_row", "names_mode", "footer_rows", "text_columns", "na_markers"}
    if type(value) is not dict or any(type(k) is not str or k not in allowed for k in value):
        raise _invalid("read_options")
    result = dict(value)
    for field, val in result.items():
        if field == "sheet":
            if val is not None:
                _text(val, field)
        elif field in {"header_rows", "name_row", "footer_rows"}:
            if val is not None and (type(val) is not int or not {"header_rows": 0, "name_row": 1, "footer_rows": 0}[field] <= val <= {"header_rows": 20, "name_row": 20, "footer_rows": 200}[field]):
                raise _invalid(field)
        elif field == "names_mode":
            if val is not None and val not in ("row", "combine"):
                raise _invalid(field)
        elif field == "text_columns":
            if val is not None:
                _names(val, field, 1000)
        else:
            _names(val, field, 256, empty_values=True)
    if result.get("header_rows") and result.get("name_row") and result["name_row"] > result["header_rows"]:
        raise _invalid("name_row")
    return copy.deepcopy(result)


def _candidate_arg(value: Any) -> list[list[str]] | None:
    if value is None:
        return None
    if type(value) is not list or len(value) > 12:
        raise _invalid("key_candidates")
    result = [_names(group, "key_candidates", 3) for group in value]
    if any(not group for group in result) or len({tuple(g) for g in result}) != len(result):
        raise _invalid("key_candidates")
    return result


def _canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _calculator_versions() -> dict:
    def version(name):
        try:
            return metadata.version(name)
        except metadata.PackageNotFoundError:
            return "未安装"
    return {"engineVersion": version("killstata-econometrics-engine"), "pythonVersion": sys.version.split()[0],
            "libraries": {name: version(name) for name in ("pandas", "numpy", "openpyxl", "xlrd", "pyarrow")}}


def _is_entity(name: str) -> bool:
    # 与 data_preprocess._looks_like_entity_column_name 的纯规则相同；避免导入其 scipy/预处理工作流。
    english = r"(?:id|code|entity|unit|individual|firm|company|school|store|province|city|county|district|region|state)"
    chinese = r"(?:复合实体键|行政区划|省份|地区|地市|区县|乡镇|企业|公司|学校|门店|机构|单位|个人|个体|村|省|市|区|县)"
    name = name.strip().lower()
    return bool(re.fullmatch(rf"{english}(?:[_\s-]+{english})*(?:[_\s-]?(?:id|code|name))?", name)
                or re.fullmatch(rf"{chinese}(?:[_\s-]+{chinese})*(?:[_\s-]?(?:名称|编号|代码))?", name))


def _sample_indexes(n: int, maximum: int) -> list[int]:
    if n <= maximum:
        return list(range(n))
    if maximum == 1:
        return [0]
    return [i * (n - 1) // (maximum - 1) for i in range(maximum)]


def _exact_number(value: Any) -> int | float | str:
    value = value.item() if isinstance(value, np.generic) else value
    if abs(value) > _SAFE_INTEGER and -(2**63) <= value < 2**63 and (isinstance(value, int) or value.is_integer()):
        return str(int(value))
    return 0.0 if isinstance(value, float) and value == 0 else value


def _integer_string(value: Any) -> bool:
    return (type(value) is str and len(value) <= 20 and re.fullmatch(r"-?(?:0|[1-9][0-9]*)", value) is not None
            and -(2**63) <= int(value) < 2**63 and abs(int(value)) > _SAFE_INTEGER)


def _exact_number_valid(value: Any) -> bool:
    if type(value) is str:
        return _integer_string(value)
    if type(value) is int:
        return abs(value) <= _SAFE_INTEGER
    if type(value) is float:
        return math.isfinite(value) and (abs(value) <= _SAFE_INTEGER or value < -(2**63) or value >= 2**63)
    return False


def _utf16_len(text: str) -> int:
    return sum(2 if ord(ch) > 0xFFFF else 1 for ch in text)


def _clip_utf16(text: str, max_units: int) -> tuple[str, bool]:
    units = 0
    for idx, ch in enumerate(text):
        step = 2 if ord(ch) > 0xFFFF else 1
        if units + step > max_units:
            return text[:idx], True
        units += step
    return text, False


def _value(value: Any) -> dict:
    if pd.isna(value):
        return {"type": "missing", "value": None, "truncated": False}
    if isinstance(value, (bool, np.bool_)):
        return {"type": "bool", "value": bool(value), "truncated": False}
    if isinstance(value, (int, float, np.integer, np.floating)):
        if not math.isfinite(float(value)):
            return {"type": "nonfinite", "value": "+Infinity" if value > 0 else "-Infinity", "truncated": False}
        value = _exact_number(value)
        return {"type": "integer" if isinstance(value, str) else "number", "value": value, "truncated": False}
    text = value.isoformat() if isinstance(value, (dt.date, dt.datetime, dt.time, pd.Timestamp)) else str(value)
    clipped, truncated = _clip_utf16(text, 160)
    return {"type": "date" if isinstance(value, (dt.date, dt.datetime, dt.time, pd.Timestamp)) else "text",
            "value": clipped, "truncated": truncated}


def _column(series, index: int, receipt: dict) -> dict:
    missing = int(series.isna().sum())
    values = series.dropna()
    numeric = pd.api.types.is_numeric_dtype(series.dtype) and not pd.api.types.is_bool_dtype(series.dtype)
    logical = ("bool" if pd.api.types.is_bool_dtype(series.dtype) else "numeric" if numeric else
               "date" if pd.api.types.is_datetime64_any_dtype(series.dtype) else "text" if pd.api.types.is_string_dtype(series.dtype) else "other")
    native_finite = [v for v in values if math.isfinite(float(v))] if numeric else []
    finite = np.asarray(native_finite, dtype=float)
    finite[finite == 0] = 0.0
    nonfinite = len(values) - len(finite) if numeric else 0
    summary = None
    if len(finite):
        with np.errstate(over="ignore", invalid="ignore"):
            q = np.quantile(finite, [.25, .5, .75], method="linear")
            raw = {"n": len(finite), "arithmetic": "float64", "min": _exact_number(min(native_finite)), "q25": float(q[0]), "median": float(q[1]),
                   "q75": float(q[2]), "max": _exact_number(max(native_finite)), "mean": float(finite.mean()),
                   "std": float(finite.std(ddof=1)) if len(finite) >= 2 else None}
        summary = {k: (None if isinstance(v, float) and not math.isfinite(v) else v) for k, v in raw.items()}
    # 与 nunique 沿用同一原生值等价口径；符号零仅在统计副本/输出中规范化。
    counts = [(0.0 if isinstance(v, (float, np.floating)) and v == 0 else v, int(count))
              for v, count in values.value_counts(sort=False).items()]
    top = [{**_value(v), "count": count} for v, count in sorted(counts, key=lambda kv: (-kv[1], _value(kv[0])["type"].encode("utf-8"), str(kv[0]).encode("utf-8")))[:5]]
    return {"index": index, "name": series.name, "pandasDtype": str(series.dtype), "logicalType": logical,
            "observed": len(series), "missing": missing, "nonFinite": nonfinite, "uniqueNonMissing": int(values.nunique()),
            "constant": bool(values.nunique() == 1) if len(values) else None,
            "leadingZeroRetainedCount": sum(isinstance(v, str) and bool(re.fullmatch(r"0\d+", v)) for v in values),
            "readDiagnostics": _read_diagnostics(receipt, series.name), "numeric": summary, "topValues": top}


def _read_diagnostics(receipt: dict, name: str) -> dict:
    read = receipt["columns"].get(name, {})
    result = {"scope": "full_read", **{k: copy.deepcopy(read.get(k)) for k in _DIAGNOSTICS},
              "labels": copy.deepcopy(receipt["labels"].get(name))}
    if result["unparsed"] is not None:
        raw = result["unparsed"]
        examples, summary = _bounded_strings(raw["examples"], 5, 160)
        result["unparsed"] = {"count": raw["count"], "examples": examples, "exampleSummary": summary}
    return result


def _bounded_strings(values: list[str], limit: int, characters: int) -> tuple[list[str], dict]:
    included = values[:limit]
    clipped = [_clip_utf16(v, characters) for v in included]
    return ([text for text, _ in clipped],
            {"total": len(values), "included": len(included), "omitted": len(values) - len(included),
             "truncated": sum(1 for _, trunc in clipped if trunc)})


def _global_read_diagnostics(receipt: dict) -> dict:
    messages, summary = _bounded_strings(receipt["warnings"], 20, 160)
    return {"scope": "full_read", "confirmedByUser": receipt["confirmedByUser"], "fullReadRows": receipt["rows"],
            "warnings": messages, "warningSummary": summary, "warningOmissionReason": None}


def _key(frame, columns: list[str], origin: str, positions: list[int], full: bool) -> dict:
    key = frame[columns]
    null = key.isna().any(axis=1)
    duplicate = key.duplicated(keep=False)
    nulls, duplicates = int(null.sum()), int(duplicate.sum())
    unique = not nulls and not duplicates
    bad = [i for i, (n, d) in enumerate(zip(null, duplicate)) if n or d][:5]
    return {"columns": columns, "origin": origin, "nullKeyRows": nulls, "duplicateRows": duplicates,
            "duplicateExcessRows": int(key.duplicated(keep="first").sum()),
            "distinctNonNullKeys": int(key[~null].drop_duplicates().shape[0]),
            "observedUnique": unique, "fullTableUnique": unique if full else (False if not unique else None),
            "examples": [{"values": [_value(key[column].iloc[i]) for column in columns], "sourcePosition": positions[i]} for i in bad]}


def _time(frame, name: str, entities: list[str]) -> dict:
    series = frame[name]
    nonmissing = series.dropna()
    def year(value):
        try:
            number = float(value)
            return not isinstance(value, (bool, np.bool_)) and math.isfinite(number) and number.is_integer() and 1000 <= number <= 9999 and (not isinstance(value, str) or bool(re.fullmatch(r"[1-9]\d{3}", value)))
        except (TypeError, ValueError):
            return False
    year_mode = bool(len(nonmissing)) and all(year(v) for v in nonmissing)
    parsed, period_values, years, monthdays = [], [], Counter(), Counter()
    saw_datetime = False
    for value in series:
        if pd.isna(value):
            parsed.append(None); continue
        date = None
        if year_mode:
            period = int(value); years[str(period)] += 1
        else:
            if isinstance(value, (dt.datetime, dt.date, pd.Timestamp)):
                date = value
                saw_datetime |= isinstance(value, (dt.datetime, pd.Timestamp))
            elif isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
                try:
                    date = dt.date.fromisoformat(value)
                except ValueError:
                    pass
            elif isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?", value):
                try:
                    date = dt.datetime.fromisoformat(value); saw_datetime = True
                except ValueError:
                    pass
            if date is None:
                parsed.append(None); continue
            period = date.isoformat(); years[str(date.year)] += 1; monthdays[date.strftime("%m-%d")] += 1
        parsed.append(period); period_values.append(period)
    coverage = []
    periods = set(period_values)
    for entity in entities:
        per_period = {}
        entity_periods = {}
        for value, period in zip(frame[entity], parsed):
            if period is None or pd.isna(value):
                continue
            token = (type(value).__name__, str(value))
            per_period.setdefault(period, set()).add(token)
            entity_periods.setdefault(token, set()).add(period)
        sizes = [len(per_period.get(period, set())) for period in periods]
        coverage.append({"column": entity, "entitiesObserved": len(entity_periods), "periodsObserved": len(periods),
                         "minEntitiesPerPeriod": min(sizes) if sizes else None, "maxEntitiesPerPeriod": max(sizes) if sizes else None,
                         "entitiesInEveryObservedPeriod": sum(len(v) == len(periods) for v in entity_periods.values())})
    return {"column": name, "encoding": "year_integer" if year_mode else "datetime" if saw_datetime else "iso_date" if period_values else "unparsed",
            "parsed": len(period_values), "missing": int(series.isna().sum()), "unparsed": len(nonmissing) - len(period_values),
            "min": min(period_values) if period_values else None, "max": max(period_values) if period_values else None,
            "uniquePeriods": len(set(period_values)), "yearCounts": dict(sorted(years.items())),
            "monthDayCounts": dict(sorted(monthdays.items())), "entityCoverage": coverage}


def _compute_profile(frame, receipt: dict, header: dict, keys: list[dict], times: list[str], entities: list[str], indexes: list[int]) -> dict:
    sample = frame.iloc[indexes]
    positions = [receipt["sourcePositions"][i] for i in indexes]
    columns = [_column(sample[name], i, receipt) for i, name in enumerate(frame.columns)]
    time = [_time(sample, name, entities) for name in times]
    suspicions = []
    key_col_names = {c for k in keys for c in k["columns"]}
    for item in time:
        if len(item["monthDayCounts"]) > 1:
            suspicions.append({"code": "mixed_reporting_dates", "column": item["column"],
                               "evidence": "timeCoverage.monthDayCounts", "observed": item["monthDayCounts"], "ruleVersion": "reporting-dates-v1"})
        years = sorted(int(y) for y in item["yearCounts"])
        global_year_gaps = [[years[i], years[i + 1]] for i in range(len(years) - 1) if years[i + 1] - years[i] > 1]
        entity_gap_count = 0
        gap_examples = []
        if item["encoding"] == "year_integer" and entities:
            time_col = item["column"]
            for entity in entities:
                entity_years: dict[tuple[str, str], set[int]] = {}
                for ev, tv in zip(sample[entity], sample[time_col]):
                    if pd.isna(ev) or pd.isna(tv):
                        continue
                    try:
                        yv = int(float(tv))
                    except (TypeError, ValueError):
                        continue
                    entity_years.setdefault((type(ev).__name__, str(ev)), set()).add(yv)
                for (_, ev_str), ys in sorted(entity_years.items()):
                    if len(ys) < 2:
                        continue
                    sorted_ys = sorted(ys)
                    gaps = []
                    for i in range(len(sorted_ys) - 1):
                        if sorted_ys[i + 1] - sorted_ys[i] > 1:
                            for missing_y in range(sorted_ys[i] + 1, sorted_ys[i + 1]):
                                gaps.append(missing_y)
                                if len(gaps) >= 5:
                                    break
                        if len(gaps) >= 5:
                            break
                    if gaps:
                        entity_gap_count += 1
                        if len(gap_examples) < 5:
                            label = f"{entity}:{ev_str}" if len(entities) > 1 else ev_str
                            gap_examples.append([label[:40], gaps])
        if global_year_gaps or entity_gap_count > 0:
            suspicions.append({
                "code": "panel_time_gap",
                "column": item["column"],
                "evidence": "timeCoverage+entity_periods",
                "observed": {
                    "globalYearGaps": global_year_gaps[:5],
                    "totalGlobalYearGaps": len(global_year_gaps),
                    "entityInteriorGapCount": entity_gap_count,
                    "examples": gap_examples[:5],
                },
                "ruleVersion": "panel-time-gap-v1",
            })
    for column in columns:
        name = column["name"]
        labels = receipt["labels"].get(name, [])
        literals = list(dict.fromkeys(_UNIT_LITERAL.findall(" ".join([name, *labels]))))
        if literals and column["numeric"]:
            positive = [float(v) for v in sample[name].dropna() if math.isfinite(float(v)) and v > 0]
            magnitudes = Counter(int(math.floor(math.log10(v))) for v in positive)
            if len(positive) >= 20 and max(magnitudes) - min(magnitudes) >= 4:
                suspicions.append({"code": "possible_mixed_scale", "column": name, "evidence": "columns.numeric+readDiagnostics.labels+column_name",
                                   "observed": {"unitLiterals": literals, "magnitudeCounts": {str(k): magnitudes[k] for k in sorted(magnitudes)}},
                                   "ruleVersion": "unit-literal-magnitude-v1"})
        if column["numeric"] is not None:
            sentinel_counts: Counter[str] = Counter()
            for raw_val in sample[name].dropna():
                if isinstance(raw_val, (bool, np.bool_)):
                    continue
                fv = float(raw_val)
                if math.isfinite(fv) and abs(fv) <= 99999 and fv.is_integer() and int(fv) in _SENTINEL_CODES:
                    sentinel_counts[str(int(fv))] += 1
            if sentinel_counts:
                suspicions.append({
                    "code": "numeric_sentinel_codes",
                    "column": name,
                    "evidence": "columns.numeric+sample_values",
                    "observed": {
                        "sentinels": {k: sentinel_counts[k] for k in sorted(sentinel_counts, key=int)},
                        "totalSentinelRows": sum(sentinel_counts.values()),
                        "observedRows": len(sample),
                    },
                    "ruleVersion": "numeric-sentinel-v1",
                })
            summary = column["numeric"]
            if summary["n"] >= 20:
                q25, q75 = summary["q25"], summary["q75"]
                mean, std = summary["mean"], summary["std"]
                iqr = (q75 - q25) if (q25 is not None and q75 is not None) else 0.0
                if not math.isfinite(iqr):
                    iqr = 0.0
                finite_vals = np.asarray([float(v) for v in sample[name].dropna() if math.isfinite(float(v))], dtype=float)
                lower_fence = (q25 - 3.0 * iqr) if iqr > 0 else None
                upper_fence = (q75 + 3.0 * iqr) if iqr > 0 else None
                if lower_fence is not None and not math.isfinite(lower_fence):
                    lower_fence = None
                if upper_fence is not None and not math.isfinite(upper_fence):
                    upper_fence = None
                lower_out = int(np.sum(finite_vals < lower_fence)) if lower_fence is not None else 0
                upper_out = int(np.sum(finite_vals > upper_fence)) if upper_fence is not None else 0
                outlier_count = lower_out + upper_out
                skew = None
                if std is not None and std > 0 and mean is not None and len(finite_vals) >= 20:
                    with np.errstate(over="ignore", invalid="ignore"):
                        raw_skew = float(np.mean(((finite_vals - mean) / std) ** 3))
                    if math.isfinite(raw_skew):
                        skew = round(raw_skew, 6)
                if (iqr > 0 and outlier_count > 0) or (skew is not None and abs(skew) >= 3.0):
                    suspicions.append({
                        "code": "extreme_outliers",
                        "column": name,
                        "evidence": "columns.numeric+sample_values",
                        "observed": {
                            "n": int(summary["n"]),
                            "iqr": float(iqr),
                            "outlierCount": outlier_count,
                            "lowerOutliers": lower_out,
                            "upperOutliers": upper_out,
                            "lowerFence": float(lower_fence) if lower_fence is not None else None,
                            "upperFence": float(upper_fence) if upper_fence is not None else None,
                            "skewness": skew,
                        },
                        "ruleVersion": "iqr-skew-v1",
                    })
        present = column["observed"] - column["missing"]
        top_count = column["topValues"][0]["count"] if column["topValues"] else 0
        const_kind = None
        if column["observed"] >= 2 and present == 0:
            const_kind = "all_missing"
        elif column["observed"] >= 2 and column["constant"] is True:
            const_kind = "constant"
        elif present >= 20 and column["uniqueNonMissing"] >= 2 and (top_count / present) >= 0.99:
            const_kind = "near_constant"
        if const_kind is not None:
            suspicions.append({
                "code": "constant_or_near_constant",
                "column": name,
                "evidence": "columns.constant+topValues",
                "observed": {
                    "kind": const_kind,
                    "observed": column["observed"],
                    "present": present,
                    "uniqueNonMissing": column["uniqueNonMissing"],
                    "topShare": round(top_count / present, 6) if present else None,
                },
                "ruleVersion": "constant-column-v1",
            })
        is_key_or_entity = _is_entity(name) or name in key_col_names
        if is_key_or_entity or column["logicalType"] == "text":
            col_diag = receipt["columns"].get(name, {})
            trimmed = int(col_diag.get("trimmedWhitespace") or 0)
            inner = int(col_diag.get("innerWhitespace") or 0)
            groups: dict[str, set[str]] = {}
            untrimmed = 0
            for raw_val in sample[name].dropna():
                if isinstance(raw_val, str):
                    if raw_val != raw_val.strip():
                        untrimmed += 1
                    norm = re.sub(r"\s+", "", raw_val).casefold()
                    if norm:
                        groups.setdefault(norm, set()).add(raw_val[:40])
            collisions = sorted(sorted(vs)[:3] for vs in groups.values() if len(vs) >= 2)
            total_trimmed = trimmed + untrimmed
            if collisions or (is_key_or_entity and (total_trimmed > 0 or inner > 0)):
                suspicions.append({
                    "code": "entity_id_drift",
                    "column": name,
                    "evidence": "columns.text+readDiagnostics+sample_values",
                    "observed": {
                        "trimmedWhitespaceCount": total_trimmed,
                        "innerWhitespaceCount": inner,
                        "collisionGroupCount": len(collisions),
                        "examples": collisions[:3],
                    },
                    "ruleVersion": "entity-id-drift-v1",
                })
    suspicions = suspicions[:min(len(columns) * 6 + 4, 256)]
    return {**copy.deepcopy(header), "columns": columns,
            "keyCandidates": [_key(sample, k["columns"], k["origin"], positions, header["scope"]["kind"] == "full") for k in keys],
            "timeCoverage": time, "suspicions": suspicions}


def _require(ok: bool) -> None:
    if not ok:
        raise ValueError("invalid profile")


def _int(value, maximum):
    return type(value) is int and 0 <= value <= maximum


def _validate_string_summary(values: Any, summary: Any, limit: int, characters: int, maximum: int) -> None:
    _require(type(values) is list and len(values) <= limit and all(type(v) is str and _utf16_len(v) <= characters for v in values))
    _require(type(summary) is dict and set(summary) == {"total", "included", "omitted", "truncated"})
    _require(all(_int(v, maximum) for v in summary.values()))
    _require(summary["included"] == len(values) and summary["total"] == summary["included"] + summary["omitted"] and summary["truncated"] <= summary["included"])


def _valid_global_diagnostics(value: Any, rows: int) -> bool:
    try:
        _require(type(value) is dict and set(value) == {"scope", "confirmedByUser", "fullReadRows", "warnings", "warningSummary", "warningOmissionReason"})
        _require(value["scope"] == "full_read" and type(value["confirmedByUser"]) is bool and type(value["fullReadRows"]) is int and value["fullReadRows"] == rows)
        _validate_string_summary(value["warnings"], value["warningSummary"], 20, 160, 2**63 - 1)
        _require(value["warningOmissionReason"] in (None, "column_selection"))
        _require(value["warningOmissionReason"] is None or not value["warnings"])
        return True
    except (KeyError, TypeError, ValueError):
        return False


def _valid_profile(profile: Any, header: dict | None = None) -> bool:
    """完整结构/有限JSON/计数自洽验证；不是来源认证或统计真实性证明。"""
    try:
        _canonical(profile)
        _require(type(profile) is dict and set(profile) == {"schema", "version", "inputSHA256", "readSpecHash", "effectiveReadSpec", "calculator", "evidence", "table", "scope", *_SECTIONS})
        _require(profile["schema"] == "killstata_data_profile" and type(profile["version"]) is int and profile["version"] == 2)
        for name in ("inputSHA256", "readSpecHash"):
            _require(type(profile[name]) is str and re.fullmatch(r"[0-9a-f]{64}", profile[name]) is not None)
        _require(profile["evidence"] == {"computation": "owned_reader_call", "sourceAuthentication": "unverified"})
        _require(profile["readSpecHash"] == make_read_identity(profile["inputSHA256"], profile["effectiveReadSpec"], [])["read_sha256"])
        calculator = profile["calculator"]
        _require(type(calculator) is dict and set(calculator) == {"version", "engineVersion", "pythonVersion", "libraries", "policy"})
        _require(all(type(calculator[k]) is str and calculator[k] for k in ("version", "engineVersion", "pythonVersion")))
        _require(calculator["version"] == PROFILER_VERSION)
        _require(type(calculator["libraries"]) is dict and all(type(k) is str and type(v) is str for k, v in calculator["libraries"].items()))
        policy = calculator["policy"]
        _require(type(policy) is dict and set(policy) == {"maxRows", "sampling", "quantileInterpolation", "candidateRules", "timeRules", "unitRules", "suspicionRules", "topValues", "exampleLimit", "exampleCharacters", "warningLimit", "warningCharacters"})
        _require(type(policy["maxRows"]) is int and policy["maxRows"] > 0)
        _require({k: v for k, v in policy.items() if k != "maxRows"} == {k: v for k, v in _policy(1).items() if k != "maxRows"})
        table, scope = profile["table"], profile["scope"]
        _require(type(table) is dict and set(table) == {"rows", "columns", "droppedEmptyRows"} and all(_int(v, 2**63 - 1) for v in table.values()))
        n, count = scope["observedRows"], table["columns"]
        _require(type(scope) is dict and set(scope) == {"kind", "populationRows", "observedRows", "strategy", "positionsSha256"})
        _require(type(scope["populationRows"]) is int and scope["populationRows"] == table["rows"] and _int(n, table["rows"]) and n == min(table["rows"], policy["maxRows"]))
        _require(scope["kind"] == ("full" if n == table["rows"] else "sample") and scope["strategy"] == ("all" if n == table["rows"] else "evenly_spaced_v1"))
        _require(type(scope["positionsSha256"]) is str and re.fullmatch(r"[0-9a-f]{64}", scope["positionsSha256"]) is not None)
        if header is not None:
            _require(all(profile[k] == v for k, v in header.items()))
        columns = profile["columns"]
        _require(type(columns) is list and len(columns) == count)
        names = []
        for i, col in enumerate(columns):
            _require(type(col) is dict and set(col) == {"index", "name", "pandasDtype", "logicalType", "observed", "missing", "nonFinite", "uniqueNonMissing", "constant", "leadingZeroRetainedCount", "readDiagnostics", "numeric", "topValues"})
            _require(type(col["index"]) is int and col["index"] == i and type(col["name"]) is str and col["name"] and type(col["pandasDtype"]) is str)
            names.append(col["name"])
            _require(col["logicalType"] in {"numeric", "text", "date", "bool", "other"} and type(col["observed"]) is int and col["observed"] == n)
            _require(all(_int(col[k], n) for k in ("missing", "nonFinite", "uniqueNonMissing", "leadingZeroRetainedCount")))
            present = n - col["missing"]
            _require(col["uniqueNonMissing"] <= present and col["nonFinite"] <= present and col["leadingZeroRetainedCount"] <= present)
            _require(col["constant"] is (None if not present else col["uniqueNonMissing"] == 1))
            _require(type(col["readDiagnostics"]) is dict and set(col["readDiagnostics"]) == {*_DIAGNOSTICS, "labels", "scope"} and col["readDiagnostics"]["scope"] == "full_read")
            diag = col["readDiagnostics"]
            _require(all(diag[k] is None or _int(diag[k], table["rows"]) for k in _DIAGNOSTICS if k not in {"unparsed", "precisionPreservedAsText"}))
            _require(diag["labels"] is None or (type(diag["labels"]) is list and all(type(v) is str for v in diag["labels"])))
            if diag["unparsed"] is not None:
                _require(type(diag["unparsed"]) is dict and set(diag["unparsed"]) == {"count", "examples", "exampleSummary"} and _int(diag["unparsed"]["count"], table["rows"]))
                _validate_string_summary(diag["unparsed"]["examples"], diag["unparsed"]["exampleSummary"], 5, 160, diag["unparsed"]["count"])
            precision = diag["precisionPreservedAsText"]
            if precision is not None:
                _require(type(precision) is dict and set(precision) == {"count", "reasons"})
                _require(_int(precision["count"], table["rows"]) and precision["count"] > 0 and col["logicalType"] == "text")
                reasons = precision["reasons"]
                _require(type(reasons) is list and 1 <= len(reasons) <= 3 and all(type(v) is str for v in reasons))
                _require(reasons == sorted(set(reasons)) and set(reasons) <= {"integer_out_of_int64", "float64_precision_loss", "float64_underflow"})
            summary = col["numeric"]
            if summary is not None:
                _require(type(summary) is dict and set(summary) == {"n", "arithmetic", "min", "q25", "median", "q75", "max", "mean", "std"})
                _require(summary["arithmetic"] == "float64")
                _require(col["logicalType"] == "numeric" and type(summary["n"]) is int and summary["n"] == present - col["nonFinite"] and summary["n"] > 0)
                _require(all(summary[k] is None or _exact_number_valid(summary[k]) for k in ("min", "max")))
                _require(all(summary[k] is None or (type(summary[k]) in (int, float) and math.isfinite(summary[k])) for k in ("q25", "median", "q75", "mean", "std")))
                low, high = (int(summary[k]) if type(summary[k]) is str else summary[k] for k in ("min", "max"))
                _require(low is None or high is None or low <= high)
                quantiles = [summary[k] for k in ("q25", "median", "q75") if summary[k] is not None]
                _require(all(a <= b for a, b in zip(quantiles, quantiles[1:])))
                # 分位数已声明float64近似；先将实际极值投影至同一精度，再核边界。
                _require(all((low is None or float(low) <= q) and (high is None or q <= float(high)) for q in quantiles))
                _require(summary["std"] is None or summary["std"] >= 0)
                _require(summary["n"] >= 2 or summary["std"] is None)
            else:
                _require(col["logicalType"] != "numeric" or present == col["nonFinite"])
            top = col["topValues"]
            _require(type(top) is list and len(top) == min(5, col["uniqueNonMissing"]))
            _require(sum(v["count"] for v in top) <= present)
            _require(col["uniqueNonMissing"] > 5 or sum(v["count"] for v in top) == present)
            _require(all(a["count"] >= b["count"] for a, b in zip(top, top[1:])))
            for value in top:
                _require(set(value) == {"type", "value", "truncated", "count"} and _int(value["count"], present) and value["count"] > 0)
                _validate_value({k: v for k, v in value.items() if k != "count"})
                _require(value["type"] != "missing")
        _require(len(set(names)) == len(names))
        keys = profile["keyCandidates"]
        _require(type(keys) is list and len(keys) <= 12)
        for key in keys:
            _require(type(key) is dict and set(key) == {"columns", "origin", "nullKeyRows", "duplicateRows", "duplicateExcessRows", "distinctNonNullKeys", "observedUnique", "fullTableUnique", "examples"})
            _require(1 <= len(_names(key["columns"], "cache", 3)) <= 3 and all(c in names for c in key["columns"]) and key["origin"] in {"explicit", "name_candidate"})
            _require(all(_int(key[k], n) for k in ("nullKeyRows", "duplicateRows", "duplicateExcessRows", "distinctNonNullKeys")))
            _require(key["duplicateExcessRows"] <= key["duplicateRows"] and key["distinctNonNullKeys"] <= n - key["nullKeyRows"])
            unique = key["nullKeyRows"] == key["duplicateRows"] == 0
            _require(key["observedUnique"] is unique and key["fullTableUnique"] is (unique if scope["kind"] == "full" else False if not unique else None))
            _require(type(key["examples"]) is list and len(key["examples"]) <= 5)
            for example in key["examples"]:
                _require(type(example) is dict and set(example) == {"values", "sourcePosition"} and type(example["sourcePosition"]) is int and 1 <= example["sourcePosition"] <= 2**63 - 1)
                _require(type(example["values"]) is list and len(example["values"]) == len(key["columns"]))
                for value in example["values"]:
                    _validate_value(value)
        times = profile["timeCoverage"]
        _require(type(times) is list and len(times) <= 4)
        for item in times:
            _require(type(item) is dict and set(item) == {"column", "encoding", "parsed", "missing", "unparsed", "min", "max", "uniquePeriods", "yearCounts", "monthDayCounts", "entityCoverage"})
            _require(item["column"] in names and item["encoding"] in {"year_integer", "iso_date", "datetime", "unparsed"})
            _require(all(_int(item[k], n) for k in ("parsed", "missing", "unparsed", "uniquePeriods")) and item["parsed"] + item["missing"] + item["unparsed"] == n and item["uniquePeriods"] <= item["parsed"])
            _require((item["min"] is None and item["max"] is None) if not item["parsed"] else type(item["min"]) in (str, int) and type(item["max"]) is type(item["min"]) and item["min"] <= item["max"])
            for field in ("yearCounts", "monthDayCounts"):
                _require(type(item[field]) is dict and all(type(k) is str and _int(v, n) and v > 0 for k, v in item[field].items()))
            _require(sum(item["yearCounts"].values()) == item["parsed"] and sum(item["monthDayCounts"].values()) == (0 if item["encoding"] in {"year_integer", "unparsed"} else item["parsed"]))
            _require(type(item["entityCoverage"]) is list and len(item["entityCoverage"]) <= 8)
            for coverage in item["entityCoverage"]:
                _require(type(coverage) is dict and set(coverage) == {"column", "entitiesObserved", "periodsObserved", "minEntitiesPerPeriod", "maxEntitiesPerPeriod", "entitiesInEveryObservedPeriod"} and coverage["column"] in names)
                _require(_int(coverage["entitiesObserved"], n) and coverage["periodsObserved"] == item["uniquePeriods"] and _int(coverage["entitiesInEveryObservedPeriod"], coverage["entitiesObserved"]))
                if not item["parsed"]:
                    _require(coverage["minEntitiesPerPeriod"] is None and coverage["maxEntitiesPerPeriod"] is None)
                else:
                    _require(_int(coverage["minEntitiesPerPeriod"], n) and _int(coverage["maxEntitiesPerPeriod"], n) and coverage["minEntitiesPerPeriod"] <= coverage["maxEntitiesPerPeriod"] <= coverage["entitiesObserved"])
        suspicions = profile["suspicions"]
        _require(type(suspicions) is list and len(suspicions) <= min(count * 6 + 4, 256))
        for suspicion in suspicions:
            _require(type(suspicion) is dict and set(suspicion) == {"code", "column", "evidence", "observed", "ruleVersion"})
            _require(suspicion["column"] in names and suspicion["code"] in _SUSPICION_CODES and type(suspicion["evidence"]) is str and type(suspicion["ruleVersion"]) is str and type(suspicion["observed"]) is dict)
            observed = suspicion["observed"]
            code = suspicion["code"]
            if code == "mixed_reporting_dates":
                _require(suspicion["ruleVersion"] == "reporting-dates-v1" and suspicion["evidence"] == "timeCoverage.monthDayCounts")
                _require(len(observed) > 1 and any(t["column"] == suspicion["column"] and t["monthDayCounts"] == observed for t in times))
            elif code == "possible_mixed_scale":
                _require(suspicion["ruleVersion"] == "unit-literal-magnitude-v1" and suspicion["evidence"] == "columns.numeric+readDiagnostics.labels+column_name")
                _require(set(observed) == {"unitLiterals", "magnitudeCounts"} and type(observed["unitLiterals"]) is list and observed["unitLiterals"] and all(type(v) is str and _UNIT_LITERAL.fullmatch(v) for v in observed["unitLiterals"]))
                magnitudes = observed["magnitudeCounts"]
                _require(type(magnitudes) is dict and magnitudes and all(type(k) is str and re.fullmatch(r"-?\d{1,3}", k) and _int(v, n) and v > 0 for k, v in magnitudes.items()))
                _require(20 <= sum(magnitudes.values()) <= n and max(map(int, magnitudes)) - min(map(int, magnitudes)) >= 4)
            elif code == "numeric_sentinel_codes":
                _require(suspicion["ruleVersion"] == "numeric-sentinel-v1" and suspicion["evidence"] == "columns.numeric+sample_values")
                _require(set(observed) == {"sentinels", "totalSentinelRows", "observedRows"})
                _require(type(observed["sentinels"]) is dict and observed["sentinels"] and all(type(k) is str and k in {"-9999", "-999", "9999", "99999"} and _int(v, n) and v > 0 for k, v in observed["sentinels"].items()))
                _require(_int(observed["totalSentinelRows"], n) and observed["totalSentinelRows"] == sum(observed["sentinels"].values()) and observed["observedRows"] == n)
            elif code == "extreme_outliers":
                _require(suspicion["ruleVersion"] == "iqr-skew-v1" and suspicion["evidence"] == "columns.numeric+sample_values")
                _require(set(observed) == {"n", "iqr", "outlierCount", "lowerOutliers", "upperOutliers", "lowerFence", "upperFence", "skewness"})
                _require(_int(observed["n"], n) and observed["n"] >= 20 and type(observed["iqr"]) in (int, float) and math.isfinite(observed["iqr"]) and observed["iqr"] >= 0)
                _require(_int(observed["lowerOutliers"], observed["n"]) and _int(observed["upperOutliers"], observed["n"]) and observed["outlierCount"] == observed["lowerOutliers"] + observed["upperOutliers"])
                _require(all(observed[k] is None or (type(observed[k]) in (int, float) and math.isfinite(observed[k])) for k in ("lowerFence", "upperFence", "skewness")))
            elif code == "panel_time_gap":
                _require(suspicion["ruleVersion"] == "panel-time-gap-v1" and suspicion["evidence"] == "timeCoverage+entity_periods")
                _require(set(observed) == {"globalYearGaps", "totalGlobalYearGaps", "entityInteriorGapCount", "examples"})
                _require(type(observed["globalYearGaps"]) is list and len(observed["globalYearGaps"]) <= 5 and all(type(g) is list and len(g) == 2 and all(type(y) is int and 1 <= y <= 9999 for y in g) and g[1] - g[0] > 1 for g in observed["globalYearGaps"]))
                _require(_int(observed["totalGlobalYearGaps"], n) and _int(observed["entityInteriorGapCount"], n * 8))
                _require(type(observed["examples"]) is list and len(observed["examples"]) <= 5 and all(type(ex) is list and len(ex) == 2 and type(ex[0]) is str and len(ex[0]) <= 40 and type(ex[1]) is list and 1 <= len(ex[1]) <= 5 and all(type(y) is int and 1 <= y <= 9999 for y in ex[1]) for ex in observed["examples"]))
                _require(observed["totalGlobalYearGaps"] > 0 or observed["entityInteriorGapCount"] > 0)
            elif code == "constant_or_near_constant":
                _require(suspicion["ruleVersion"] == "constant-column-v1" and suspicion["evidence"] == "columns.constant+topValues")
                _require(set(observed) == {"kind", "observed", "present", "uniqueNonMissing", "topShare"})
                _require(observed["kind"] in {"all_missing", "constant", "near_constant"} and observed["observed"] == n and _int(observed["present"], n) and _int(observed["uniqueNonMissing"], observed["present"]))
                _require(observed["topShare"] is None if observed["present"] == 0 else (type(observed["topShare"]) in (int, float) and math.isfinite(observed["topShare"]) and 0 <= observed["topShare"] <= 1))
            else:
                _require(code == "entity_id_drift" and suspicion["ruleVersion"] == "entity-id-drift-v1" and suspicion["evidence"] == "columns.text+readDiagnostics+sample_values")
                _require(set(observed) == {"trimmedWhitespaceCount", "innerWhitespaceCount", "collisionGroupCount", "examples"})
                _require(_int(observed["trimmedWhitespaceCount"], 2**63 - 1) and _int(observed["innerWhitespaceCount"], 2**63 - 1) and _int(observed["collisionGroupCount"], n))
                _require(type(observed["examples"]) is list and len(observed["examples"]) <= 3 and all(type(g) is list and 2 <= len(g) <= 3 and all(type(s) is str and len(s) <= 40 for s in g) for g in observed["examples"]))
        return True
    except (KeyError, TypeError, ValueError, EngineError, OverflowError, UnicodeError, RecursionError):
        return False


def _validate_value(value: dict) -> None:
    _require(type(value) is dict and set(value) == {"type", "value", "truncated"} and type(value["truncated"]) is bool)
    kind, item = value["type"], value["value"]
    _require(kind in {"missing", "number", "integer", "bool", "text", "date", "nonfinite"})
    _require(item is None if kind == "missing" else type(item) is bool if kind == "bool" else type(item) in (int, float) and _exact_number_valid(item) if kind == "number" else _integer_string(item) if kind == "integer" else type(item) is str and _utf16_len(item) <= 160)
    if kind == "integer":
        _require(value["truncated"] is False)
    if kind == "nonfinite":
        _require(item in {"+Infinity", "-Infinity"})


def _policy(maximum: int) -> dict:
    return {"maxRows": maximum, "sampling": "evenly_spaced_v1", "quantileInterpolation": "linear", "candidateRules": "entity-name-v1+time-name-v1",
            "timeRules": "year1000-9999+strict-iso-naive-v1", "unitRules": "unit-literal-magnitude-v1", "suspicionRules": "6dim-v1", "topValues": 5, "exampleLimit": 5, "exampleCharacters": 160,
            "warningLimit": 20, "warningCharacters": 160}


def _read_cache(path: Path, key: str, header: dict, keys: list[dict], times: list[str], names: list[str], receipt: dict) -> dict | None:
    doc = json.loads(path.read_bytes())
    _require(type(doc) is dict and set(doc) == {"schema", "version", "cacheKey", "profileSHA256", "profile"})
    _require(doc["schema"] == "killstata_data_profile_cache" and type(doc["version"]) is int and doc["version"] == 2 and doc["cacheKey"] == key)
    profile = doc["profile"]
    _require(doc["profileSHA256"] == hashlib.sha256(_canonical(profile)).hexdigest() and _valid_profile(profile, header))
    _require([c["name"] for c in profile["columns"]] == names)
    _require(all(c["readDiagnostics"] == _read_diagnostics(receipt, c["name"]) for c in profile["columns"]))
    _require([{"columns": k["columns"], "origin": k["origin"]} for k in profile["keyCandidates"]] == keys and [t["column"] for t in profile["timeCoverage"]] == times)
    return profile


def _cache_warning(message: str) -> None:
    warnings.warn(message, RuntimeWarning, stacklevel=3)


def _check_cache_path(path: Path) -> None:
    for directory in (path.parent.parent, path.parent):
        if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
            raise OSError("画像缓存目录不是当前工作区的普通目录。")
    if path.is_symlink():
        raise OSError("画像缓存文件不能是符号链接。")


def _write_cache(path: Path, key: str, profile: dict) -> None:
    _check_cache_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    doc = {"schema": "killstata_data_profile_cache", "version": 2, "cacheKey": key,
           "profileSHA256": hashlib.sha256(_canonical(profile)).hexdigest(), "profile": profile}
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".data-profile-", suffix=".tmp", delete=False) as f:
            temporary = Path(f.name)
            f.write(_canonical(doc) + b"\n")
        # 不覆盖已占据的坏/旧文件。相同新key并发写入等价的确定性内容。
        if not path.exists():
            os.rename(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def profile_table(source, *, read_options=None, max_rows=20000, key_candidates=None, time_columns=None, cache=True) -> dict:
    """只读画像；cache=True仍parse全源，不接受外部DataFrame/receipt/认证标签。"""
    if not isinstance(source, (str, Path)):
        raise _invalid("source")
    _text(str(source), "source", 16384)
    if type(max_rows) is not int or max_rows <= 0:
        raise _invalid("max_rows")
    if type(cache) is not bool:
        raise _invalid("cache")
    options = _options(read_options)
    explicit = _candidate_arg(key_candidates)
    requested_times = None if time_columns is None else _names(time_columns, "time_columns", 4)
    frame = read_table(source, **options, cache=False, verbose=False, row_id_column=None)
    receipt = copy.deepcopy(frame.attrs["read_receipt"])
    if receipt["format"] in EXCEL_FORMATS and receipt["confirmedByUser"] is not True:
        raise EngineError("READ_SPEC_REQUIRED", "Excel 画像必须先由用户确认本次文件的读取方式。", field="read_options")
    names = list(frame.columns)
    entities = [c for c in names if _is_entity(c)][:8]
    times = requested_times if requested_times is not None else [c for c in names if c.lower() in _TIME_NAMES][:4]
    groups = explicit if explicit is not None else [[c] for c in entities] + [[c, t] for c in entities for t in times if c != t]
    groups = groups[:12]
    unknown = [c for c in [*(c for group in groups for c in group), *times] if c not in names]
    if unknown:
        raise EngineError("DATA_COLUMN_MISSING", "画像请求的列不存在。", field="columns", details={"columns": list(dict.fromkeys(unknown))})
    keys = [{"columns": g, "origin": "explicit" if explicit is not None else "name_candidate"} for g in groups]
    indexes = _sample_indexes(len(frame), max_rows)
    positions = [receipt["sourcePositions"][i] for i in indexes]
    read_hash = make_read_identity(receipt["sha256"], receipt["effectiveReadSpec"], [])["read_sha256"]
    header = {"schema": "killstata_data_profile", "version": 2, "inputSHA256": receipt["sha256"], "readSpecHash": read_hash,
              "effectiveReadSpec": receipt["effectiveReadSpec"], "calculator": {"version": PROFILER_VERSION, **_calculator_versions(), "policy": _policy(max_rows)},
              "evidence": {"computation": "owned_reader_call", "sourceAuthentication": "unverified"},
              "table": {"rows": len(frame), "columns": len(names), "droppedEmptyRows": receipt["droppedEmptyRows"]},
              "scope": {"kind": "full" if len(indexes) == len(frame) else "sample", "populationRows": len(frame), "observedRows": len(indexes),
                        "strategy": "all" if len(indexes) == len(frame) else "evenly_spaced_v1",
                        "positionsSha256": hashlib.sha256(b"KillStata.profile-positions.v1\0" + _canonical(positions)).hexdigest()}}
    key_payload = {"metadataSchema": 2, "schema": header["schema"], "version": header["version"], "inputSHA256": receipt["sha256"],
                   "effectiveReadSpec": receipt["effectiveReadSpec"], "readSpecHash": read_hash, "calculator": header["calculator"],
                   "keyCandidates": keys, "timeColumns": times}
    key = hashlib.sha256(b"KillStata.data-profile.v2\0" + _canonical(key_payload)).hexdigest()
    path = Path.cwd() / ".ks-cache" / "data-profile-v2" / (key + ".json")
    result, occupied = None, False
    if cache:
        try:
            _check_cache_path(path)
            occupied = path.exists()
            if occupied:
                result = _read_cache(path, key, header, keys, times, names, receipt)
        except (OSError, ValueError, TypeError, KeyError, UnicodeError, RecursionError):
            occupied = True
            _cache_warning("画像缓存无效或不可读；保留原字节，重新计算统计。")
    if result is None:
        result = _compute_profile(frame, receipt, header, keys, times, entities, indexes)
        if not _valid_profile(result, header):
            raise EngineError("METHOD_OUTPUT_INVALID", "画像统计未通过有限JSON与结构自洽校验。")
        if cache and not occupied:
            try:
                _write_cache(path, key, result)
            except OSError:
                _cache_warning("画像缓存未写入；统计结果仍可使用。")
    # 当前确认状态和读取诊断属于本次调用，不得从同字节别名的统计缓存借用。
    result = copy.deepcopy(result)
    result["readDiagnostics"] = _global_read_diagnostics(receipt)
    return result


def select_profile(profile, *, columns=None, sections=None) -> dict:
    """定点读取现有画像；保留来源/读法/范围，参数不赋予任何处理权限。"""
    if type(profile) is not dict:
        raise _invalid("profile")
    content = {k: v for k, v in profile.items() if k != "readDiagnostics"}
    diagnostics = profile.get("readDiagnostics")
    if not _valid_profile(content) or not _valid_global_diagnostics(diagnostics, content["table"]["rows"]):
        raise _invalid("profile", "画像不是有效的完整DataProfile；该检查不认证来源。")
    selected = [c["name"] for c in content["columns"]] if columns is None else _names(columns, "columns", 100)
    requested = list(_SECTIONS) if sections is None else _names(sections, "sections", 4)
    if any(s not in _SECTIONS for s in requested):
        raise _invalid("sections")
    if any(c not in {v["name"] for v in content["columns"]} for c in selected):
        raise EngineError("DATA_COLUMN_MISSING", "定点画像请求的列不存在。", field="columns")
    result = {k: copy.deepcopy(v) for k, v in profile.items() if k not in _SECTIONS}
    if set(selected) != {c["name"] for c in content["columns"]}:
        total = diagnostics["warningSummary"]["total"]
        result["readDiagnostics"].update(warnings=[], warningSummary={"total": total, "included": 0, "omitted": total, "truncated": 0},
                                         warningOmissionReason="column_selection")
    for section in requested:
        result[section] = copy.deepcopy([v for v in content[section] if (v["name"] in selected if section == "columns" else all(c in selected for c in v["columns"]) if section == "keyCandidates" else v["column"] in selected)])
    return result
