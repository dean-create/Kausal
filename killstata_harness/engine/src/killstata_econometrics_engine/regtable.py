"""从冻结结果字节生成可追溯论文表；只排版，不拟合或认证研究结论。"""
from __future__ import annotations

import csv
import io
import json
import re

from .errors import EngineError
from .result_schema import _key, read_result_bytes

__all__ = ["build_regression_table", "render_regression_table"]
_AR_F_TABLE_SCHEMA = "killstata_ar_f_confidence_table"
_MISSING = object()
_STARS = [(0.01, "***"), (0.05, "**"), (0.10, "*")]
_STATISTICS = (
    ("nobs", "N (statistical)", "/nobs"),
    ("used_rows", "Rows used (physical)", "/sample/used_rows"),
    ("fixed_effects", "Fixed effects", "/fixed_effects"),
    ("clusters", "Clusters (variable: groups)", "/clusters"),
    ("vcov_type", "Covariance type", "/vcov/type"),
    ("vcov_detail", "Covariance detail", "/vcov/detail"),
    ("distribution", "Inference distribution", "/inference/distribution"),
    ("df", "Inference df", "/inference/df"),
    ("ci_level", "CI level", "/inference/ci_level"),
    ("small_sample", "Small-sample configuration", "/inference/small_sample"),
    ("library_config", "Inference configuration", "/inference/library_config"),
    ("r2", "R2", "/r2"), ("r2_within", "Within R2", "/r2_within"),
)


def _need(condition, field, message):
    if not condition:
        raise EngineError("INVALID_ARGUMENT", message, field=field)


def _get(record, pointer):
    """缺字段引用实际存在的最近父对象，不捏造可解析的叶指针。"""
    value, parent = record, ""
    for token in pointer.split("/")[1:]:
        token = token.replace("~1", "/").replace("~0", "~")
        if isinstance(value, dict) and token in value:
            value = value[token]
        elif isinstance(value, list) and token.isdecimal() and int(token) < len(value):
            value = value[int(token)]
        else:
            return None, parent
        parent = _key(parent, token)
    return value, parent


def _display(value, precision):
    if value is None:
        return "?"
    if type(value) is float:
        return f"{value:.{precision}f}"
    if isinstance(value, (dict, list, bool)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return str(value)


def _unwrap_nested(value):
    while isinstance(value, list) and len(value) == 1:
        value = value[0]
    if isinstance(value, list) and value and all(v == value[0] for v in value):
        return value[0]
    return value


def _fmt_academic_value(value):
    value = _unwrap_nested(value)
    if value is None:
        return None
    if type(value) is bool:
        return "True" if value else "False"
    if type(value) is int:
        return str(value)
    if type(value) is float:
        return str(int(value)) if value.is_integer() else f"{value:.4g}"
    if isinstance(value, list):
        parts = [_fmt_academic_value(v) for v in value]
        cleaned = [p for p in parts if p is not None]
        return "/".join(cleaned) if cleaned else None
    if isinstance(value, dict):
        items = []
        for k in sorted(value):
            formatted = _fmt_academic_value(value[k])
            if formatted is not None:
                items.append(f"{k}={formatted}")
        return ", ".join(items) if items else None
    return str(value)


def _format_ci_level(value):
    if type(value) not in (int, float):
        return _display(value, 3)
    pct = float(value) * 100.0
    if 0.0 < pct <= 100.0:
        rounded = round(pct, 4)
        if abs(rounded - round(rounded)) <= 1e-6:
            return f"{int(round(rounded))}%"
        return f"{rounded:g}%"
    return f"{value:g}"


def _format_small_sample(value):
    if not isinstance(value, dict):
        return _fmt_academic_value(value) or "None"
    if "df_k" in value or "effective_G" in value:
        parts = []
        df_k = _fmt_academic_value(value.get("df_k"))
        if df_k is not None:
            parts.append(f"df_k={df_k}")
        eff_g = _fmt_academic_value(value.get("effective_G"))
        if eff_g is not None:
            parts.append(f"G={eff_g}")
        if not parts:
            ssc = _fmt_academic_value(value.get("ssc"))
            if ssc is not None:
                parts.append(f"ssc={ssc}")
        if parts:
            return ", ".join(parts)
    formatted = _fmt_academic_value(value)
    return formatted if formatted is not None else "None"


def _format_library_config(value):
    if not isinstance(value, dict):
        return _fmt_academic_value(value) or "None"
    method = value.get("method")
    if isinstance(method, str) and method:
        details = []
        vcov = value.get("vcov_detail") or value.get("vcov_type")
        if isinstance(vcov, str) and vcov:
            details.append(vcov)
        if value.get("is_iv") is True:
            details.append("IV")
        if value.get("has_weights") is True:
            details.append("weighted")
        ssc = value.get("ssc")
        if isinstance(ssc, dict):
            k_fixef = ssc.get("k_fixef")
            if isinstance(k_fixef, str) and k_fixef:
                details.append(f"k_fixef={k_fixef}")
            if ssc.get("k_adj") is False:
                details.append("k_adj=False")
            if ssc.get("G_adj") is False:
                details.append("G_adj=False")
        return f"{method} ({', '.join(details)})" if details else method
    formatted = _fmt_academic_value(value)
    return formatted if formatted is not None else "None"


def _clean_managed_label(name, documents, indices):
    if len(name) >= 2 and name[0] == '"' and name[-1] == '"':
        has_trusted_label = any(
            name in indices[i] and _evidence(documents[i].data, "/coefficients/names")[0] in ("managed_execution", "library_extracted")
            for i in range(len(documents))
        )
        if has_trusted_label:
            try:
                decoded = json.loads(name)
                if isinstance(decoded, str) and decoded.strip():
                    return decoded
            except ValueError:
                pass
    return name


def _evidence(record, pointer):
    entries = [(p, e) for p, e in record.get("evidence", {}).items() if pointer == p or pointer.startswith(p + "/")]
    if not entries:
        return None, None
    path, entry = max(entries, key=lambda pair: len(pair[0]))
    return entry["source"], _key("/evidence", path)


def build_regression_table(models, *, precision=3, uncertainty="se", stars=True):
    """models只接收{id,label,role,raw:bytes}；SHA始终取自内部同buffer reader。"""
    _need(type(precision) is int and 0 <= precision <= 12, "precision", "precision必须是0至12的整数。")
    _need(uncertainty in ("se", "ci"), "uncertainty", "uncertainty只支持se或ci。")
    _need(type(stars) is bool, "stars", "stars必须是布尔值。")
    _need(isinstance(models, list) and bool(models), "models", "models必须是非空有序数组。")
    documents, metadata, names, indices = [], [], [], []
    for i, model in enumerate(models):
        field = f"models/{i}"
        _need(isinstance(model, dict) and set(model) == {"id", "label", "role", "raw"}, field, "模型需要且仅接受id/label/role/raw。")
        for key in ("id", "label"):
            _need(isinstance(model[key], str) and bool(model[key].strip()) and "\x00" not in model[key], field + "/" + key, "模型ID及标签必须是非空文本。")
        _need(model["id"] not in [m["id"] for m in metadata], field + "/id", "模型ID不能重复。")
        _need(model["role"] in ("main", "robustness", "exploratory"), field + "/role", "模型角色不受支持。")
        _need(type(model["raw"]) is bytes, field + "/raw", "raw必须是冻结的原始bytes。")
        document = read_result_bytes(model["raw"])
        coefficients = document.data["coefficients"]
        terms = coefficients["names"]
        _need(bool(terms) and all(n.strip() for n in terms) and len(set(terms)) == len(terms), field + "/coefficients/names", "空或重复系数名无法安全对齐。")
        for key in ("estimate", "std_error", "t", "p", "ci_low", "ci_high"):
            _need(key not in coefficients or len(coefficients[key]) == len(terms), field + "/coefficients/" + key, "系数向量必须与名称等长。")
        _need(all(p is None or 0 <= p <= 1 for p in coefficients.get("p", [])), field + "/coefficients/p", "p值必须在0与1之间或为null。")
        documents.append(document)
        metadata.append({key: model[key] for key in ("id", "label", "role")} | {
            "content_sha256": document.content_sha256, "schema_version": document.schema_version,
            "legacy": document.legacy, "provenance_verified": False})
        indices.append({name: j for j, name in enumerate(terms)})
        names.extend(name for name in terms if name not in names)

    def cell(i, paths, *, value=_MISSING, state=None, display=None):
        resolved = [_get(documents[i].data, p) for p in paths]
        evidence = [_evidence(documents[i].data, p) for _, p in resolved]
        if value is _MISSING:
            value = resolved[0][0]
        if state is None:
            state = "unknown" if value is None or any(source == "unknown" for source, _ in evidence) else "known"
        return {"state": state, "value": value,
                "display": ("?" if state == "unknown" else _display(value, precision)) if display is None else display,
                "sources": [{"result_id": metadata[i]["id"], "content_sha256": metadata[i]["content_sha256"], "pointer": p}
                            for p in dict.fromkeys([p for _, p in resolved] + [p for _, p in evidence if p is not None])]}

    rows = []
    for name in names:
        estimates, errors = [], []
        for i, document in enumerate(documents):
            if name not in indices[i]:
                empty = cell(i, ["/coefficients/names"], value=None, state="absent", display="—")
                estimates.append(empty); errors.append(dict(empty))
                continue
            j = indices[i][name]
            base = f"/coefficients/names/{j}"
            estimate = cell(i, [base, f"/coefficients/estimate/{j}"], value=document.data["coefficients"]["estimate"][j])
            if estimate["state"] == "known":
                estimate["display"] = f"{estimate['value']:.{precision}f}"
            if stars:
                estimate = cell(i, [base, f"/coefficients/estimate/{j}", f"/coefficients/p/{j}"], value=estimate["value"], state=estimate["state"], display=estimate["display"])
                p, _ = _get(document.data, f"/coefficients/p/{j}")
                if estimate["state"] == "known" and p is not None and _evidence(document.data, f"/coefficients/p/{j}")[0] != "unknown":
                    estimate["display"] += next((symbol for threshold, symbol in _STARS if p < threshold), "")
            estimates.append(estimate)
            fields = ("std_error",) if uncertainty == "se" else ("ci_low", "ci_high")
            paths = [f"/coefficients/{key}/{j}" for key in fields]
            values = [_get(document.data, p)[0] for p in paths]
            shown = [None if _evidence(document.data, p)[0] == "unknown" else v for p, v in zip(paths, values)]
            value = values[0] if uncertainty == "se" else values
            parts = ["?" if v is None else f"{v:.{precision}f}" for v in shown]
            display = ("?" if shown[0] is None else "(" + parts[0] + ")") if uncertainty == "se" else "[" + ", ".join(parts) + "]"
            errors.append(cell(i, [base, *paths], value=value, state="unknown" if None in shown else "known", display=display))
        row_label = _clean_managed_label(name, documents, indices)
        rows.extend([{"kind": "estimate", "name": name, "label": row_label, "cells": estimates},
                     {"kind": "uncertainty", "name": name, "label": "(SE)" if uncertainty == "se" else "(CI)", "cells": errors}])
    for name, label, pointer in _STATISTICS:
        cells = []
        for i, document in enumerate(documents):
            item = cell(i, [pointer])
            if (name == "df" and _get(document.data, "/inference/distribution")[0] == "normal"
                    and _evidence(document.data, "/inference/distribution")[0] not in (None, "unknown")):
                item = cell(i, [pointer, "/inference/distribution"], state="not_applicable", display="n/a")
            if name == "distribution" and item["value"] == "unknown":
                item.update(state="unknown", display="?")
            if name == "fixed_effects" and isinstance(item["value"], list) and item["state"] == "known":
                item["display"] = ", ".join(str(v) for v in item["value"]) if item["value"] else "None"
            if name == "ci_level" and item["state"] == "known" and type(item["value"]) in (int, float):
                item["display"] = _format_ci_level(item["value"])
            if name == "small_sample" and item["state"] == "known" and isinstance(item["value"], dict):
                item["display"] = _format_small_sample(item["value"])
            if name == "library_config" and item["state"] == "known" and isinstance(item["value"], dict):
                item["display"] = _format_library_config(item["value"])
            if name == "clusters" and item["value"] is not None:
                cluster = item["value"]
                _need(isinstance(cluster, dict) and isinstance(cluster.get("variables"), list) and isinstance(cluster.get("counts"), dict), "clusters", "旧结果聚类结构无法安全显示。")
                variables, counts = cluster["variables"], cluster["counts"]
                _need(all(isinstance(v, str) for v in variables), "clusters/variables", "聚类变量必须是文本。")
                unknown_names = _evidence(document.data, "/clusters/variables")[0] == "unknown"
                group_counts = [None if _evidence(document.data, _key("/clusters/counts", v))[0] == "unknown" else counts.get(v) for v in variables]
                paths = [pointer, "/clusters/variables", *[_key("/clusters/counts", v) for v in variables]]
                text = ", ".join(("? [" + v + "]" if unknown_names else v) + ": " + _display(n, precision) for v, n in zip(variables, group_counts))
                item = cell(i, paths, value=cluster, state="unknown" if unknown_names or None in group_counts else "known",
                            display=text if variables else ("?" if unknown_names else "None"))
            cells.append(item)
        rows.append({"kind": "statistic", "name": name, "label": label, "cells": cells})
    return {"schema": "killstata_regression_table", "version": 1,
            "options": {"precision": precision, "uncertainty": uncertainty, "stars": stars},
            "models": metadata, "rows": rows,
            "notes": {"unknown": "?", "absent": "—", "not_applicable": "n/a",
                      "stars": [{"p_lt": p, "symbol": symbol} for p, symbol in _STARS] if stars else [],
                      "model_metadata": "id/label/role are caller-supplied; source references do not certify provenance or scientific validity",
                      "csv_text_protection": "prefix apostrophe for text whose first non-whitespace/control character is = + - @; numeric cells remain numeric"}}


def render_regression_table(table, format):
    """三个格式只消费同一表数据；文本转义不修改原值与来源。"""
    _need(isinstance(format, str) and format in ("md", "csv", "tex"), "format", "只支持md/csv/tex。")
    _need(isinstance(table, dict) and table.get("schema") in ("killstata_regression_table", _AR_F_TABLE_SCHEMA) and table.get("version") == 1
          and isinstance(table.get("models"), list) and bool(table["models"]) and isinstance(table.get("rows"), list), "table", "需要version 1论文表。")
    ar_f = table["schema"] == _AR_F_TABLE_SCHEMA
    headings = ["AR-F result" if ar_f else "Term", *[m["label"] + " (" + m["role"] + ")" for m in table["models"]]]
    grid = [(headings, [True] * len(headings))]
    for row in table["rows"]:
        _need(isinstance(row, dict) and isinstance(row.get("label"), str) and isinstance(row.get("cells"), list)
              and len(row["cells"]) == len(table["models"]), "table/rows", "表格行必须与模型列对齐。")
        _need(all(isinstance(c, dict) and isinstance(c.get("display"), str) and "value" in c for c in row["cells"]), "table/rows/cells", "单元格缺少原值或显示值。")
        textual = [type(c["value"]) not in (int, float) or re.fullmatch(r"[+-]?\d+(?:\.\d+)?", c["display"]) is None for c in row["cells"]]
        grid.append(([row["label"], *[c["display"] for c in row["cells"]]], [True, *textual]))
    if format == "csv":
        output = io.StringIO(newline="")
        writer = csv.writer(output, lineterminator="\n")
        for values, textual in grid:
            writer.writerow(["'" + v if text and re.match(r"^[\s\x00-\x1f\x7f-\x9f]*[=+\-@]", v) else v for v, text in zip(values, textual)])
        return output.getvalue()
    if format == "md":
        def escape(value):
            value = value.replace("\\", "\\\\").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            if ar_f:
                value = re.sub(r"([`*_{}\[\]()!])", r"\\\1", value)
            return value.replace("|", "\\|").replace("\r\n", "\n").replace("\r", "\n").replace("\n", "<br>")
        lines = ["| " + " | ".join(escape(v) for v in values) + " |" for values, _ in grid]
        lines.insert(1, "| " + " | ".join("---" for _ in headings) + " |")
        return "\n".join(lines) + "\n"
    escapes = {"\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#", "_": r"\_",
               "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}", "\n": " ", "\r": " "}
    if ar_f:
        escapes.update({"∞": r"\ensuremath{\infty}", "∪": r"\ensuremath{\cup}", "∅": r"\ensuremath{\emptyset}"})
    lines = [" & ".join("".join(escapes.get(c, c) for c in v) for v in values) + r" \\" for values, _ in grid]
    return "\\begin{tabular}{l" + "r" * len(table["models"]) + "}\n" + "\n".join(lines) + "\n\\end{tabular}\n"
