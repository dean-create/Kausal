"""从冻结结果字节生成可追溯论文表；只排版，不拟合或认证研究结论。"""
from __future__ import annotations

import csv
import io
import json
import math
import re

from .errors import EngineError
from .result_schema import _key, read_result_bytes

__all__ = ["REPORT_PRESETS", "build_regression_table", "render_regression_table"]
_AR_F_TABLE_SCHEMA = "killstata_ar_f_confidence_table"
REPORT_PRESETS = ("default", "ej_zh", "glsj_zh", "aer", "qje", "jpe")
_ZH_PRESETS = ("ej_zh", "glsj_zh")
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
        if not math.isfinite(value):
            return "?"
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


def _is_finite_number(value):
    return type(value) in (int, float) and math.isfinite(float(value))


def _format_int_comma(value):
    if type(value) is int:
        return f"{value:,}"
    if type(value) is float and math.isfinite(value) and value.is_integer():
        return f"{int(value):,}"
    return None


def _validate_sections(sections, model_ids):
    _need(isinstance(sections, list) and bool(sections), "sections", "sections必须是非空列表。")
    seen = set()
    validated = []
    for idx, sec in enumerate(sections):
        field = f"sections/{idx}"
        _need(isinstance(sec, dict) and {"key", "title", "modelIds"}.issubset(sec), field, "section缺少必要字段。")
        key, title, mids = sec["key"], sec["title"], sec["modelIds"]
        _need(isinstance(key, str) and bool(key.strip()) and key not in seen, field + "/key", "section key无效或重复。")
        _need(isinstance(title, str) and bool(title.strip()) and "\x00" not in title, field + "/title", "section标题无效。")
        _need(isinstance(mids, list) and bool(mids) and all(isinstance(mid, str) and mid in model_ids for mid in mids),
              field + "/modelIds", "section modelIds无效。")
        seen.add(key)
        validated.append({"key": key, "title": title, "modelIds": list(mids)})
    return validated


def build_regression_table(models, *, precision=3, uncertainty="se", stars=True, preset="default", sections=None):
    """models只接收{id,label,role,raw:bytes}；SHA始终取自内部同buffer reader。"""
    _need(type(precision) is int and 0 <= precision <= 12, "precision", "precision必须是0至12的整数。")
    _need(uncertainty in ("se", "ci", "t"), "uncertainty", "uncertainty只支持se、ci或t。")
    _need(type(stars) is bool, "stars", "stars必须是布尔值。")
    _need(isinstance(preset, str) and preset in REPORT_PRESETS, "preset", "不支持的期刊体例预设。")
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

    validated_sections = _validate_sections(sections, {m["id"] for m in metadata}) if sections is not None else None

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
                if _is_finite_number(estimate["value"]):
                    estimate["display"] = f"{estimate['value']:.{precision}f}"
                else:
                    estimate["state"] = "unknown"
                    estimate["value"] = None
                    estimate["display"] = "?"
            if stars:
                estimate = cell(i, [base, f"/coefficients/estimate/{j}", f"/coefficients/p/{j}"], value=estimate["value"], state=estimate["state"], display=estimate["display"])
                p, _ = _get(document.data, f"/coefficients/p/{j}")
                if estimate["state"] == "known" and p is not None and _evidence(document.data, f"/coefficients/p/{j}")[0] != "unknown":
                    estimate["display"] += next((symbol for threshold, symbol in _STARS if p < threshold), "")
            estimates.append(estimate)

            if uncertainty == "t":
                t_path = f"/coefficients/t/{j}"
                t_val, _ = _get(document.data, t_path)
                t_ev, _ = _evidence(document.data, t_path)
                t_num = None
                t_paths = [t_path]
                if _is_finite_number(t_val) and t_ev != "unknown":
                    t_num = float(t_val)
                else:
                    est_path = f"/coefficients/estimate/{j}"
                    se_path = f"/coefficients/std_error/{j}"
                    est_val, _ = _get(document.data, est_path)
                    se_val, _ = _get(document.data, se_path)
                    est_ev, _ = _evidence(document.data, est_path)
                    se_ev, _ = _evidence(document.data, se_path)
                    if (_is_finite_number(est_val) and _is_finite_number(se_val)
                            and float(se_val) > 0.0 and est_ev != "unknown" and se_ev != "unknown"):
                        try:
                            ratio = float(est_val) / float(se_val)
                            if math.isfinite(ratio):
                                t_num = ratio
                                t_paths = [est_path, se_path]
                        except (ZeroDivisionError, OverflowError):
                            t_num = None
                display = "?" if t_num is None else f"({t_num:.{precision}f})"
                errors.append(cell(i, [base, *t_paths], value=t_num, state="unknown" if t_num is None else "known", display=display))
            else:
                fields = ("std_error",) if uncertainty == "se" else ("ci_low", "ci_high")
                paths = [f"/coefficients/{key}/{j}" for key in fields]
                values = [_get(document.data, p)[0] for p in paths]
                shown = [None if _evidence(document.data, p)[0] == "unknown" or not _is_finite_number(v) else v for p, v in zip(paths, values)]
                value = values[0] if uncertainty == "se" else values
                parts = ["?" if v is None else f"{v:.{precision}f}" for v in shown]
                display = ("?" if shown[0] is None else "(" + parts[0] + ")") if uncertainty == "se" else "[" + ", ".join(parts) + "]"
                errors.append(cell(i, [base, *paths], value=value, state="unknown" if None in shown else "known", display=display))

        row_label = _clean_managed_label(name, documents, indices)
        unc_label = "" if preset != "default" else ("(SE)" if uncertainty == "se" else ("(CI)" if uncertainty == "ci" else "(t)"))
        rows.extend([{"kind": "estimate", "name": name, "label": row_label, "cells": estimates},
                     {"kind": "uncertainty", "name": name, "label": unc_label, "cells": errors}])

    if preset == "default":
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
    else:
        is_zh = preset in _ZH_PRESETS
        fe_yes = "控制" if preset == "ej_zh" else ("是" if preset == "glsj_zh" else "Yes")
        fe_no = "否" if is_zh else "No"

        # 1) 固定效应展开行（或无固定效应时输出单行固定效应：否/No）
        fe_names = []
        for document in documents:
            fe_val, _ = _get(document.data, "/fixed_effects")
            fe_ev, _ = _evidence(document.data, "/fixed_effects")
            if fe_ev != "unknown" and isinstance(fe_val, list):
                for item in fe_val:
                    s = str(item).strip()
                    if s and s not in fe_names:
                        fe_names.append(s)

        if fe_names:
            for fe in fe_names:
                fe_label = f"{fe} 固定效应" if is_zh else f"{fe} FE"
                cells = []
                for i, document in enumerate(documents):
                    fe_val, _ = _get(document.data, "/fixed_effects")
                    fe_ev, _ = _evidence(document.data, "/fixed_effects")
                    if fe_ev == "unknown" or not isinstance(fe_val, list):
                        cells.append(cell(i, ["/fixed_effects"], value=None, state="unknown", display="?"))
                    elif fe in [str(x).strip() for x in fe_val]:
                        cells.append(cell(i, ["/fixed_effects"], value=True, state="known", display=fe_yes))
                    else:
                        cells.append(cell(i, ["/fixed_effects"], value=False, state="known", display=fe_no))
                rows.append({"kind": "statistic", "name": f"fe_{fe}", "label": fe_label, "cells": cells})
        else:
            fe_label = "固定效应" if is_zh else "Fixed effects"
            cells = []
            for i, document in enumerate(documents):
                fe_val, _ = _get(document.data, "/fixed_effects")
                fe_ev, _ = _evidence(document.data, "/fixed_effects")
                if fe_ev == "unknown" or not isinstance(fe_val, list):
                    cells.append(cell(i, ["/fixed_effects"], value=None, state="unknown", display="?"))
                else:
                    cells.append(cell(i, ["/fixed_effects"], value=fe_val, state="known", display=fe_no))
            rows.append({"kind": "statistic", "name": "fixed_effects", "label": fe_label, "cells": cells})

        # 2) 聚类标准误
        cluster_label = "聚类标准误" if is_zh else "Clustered SE"
        cluster_cells = []
        for i, document in enumerate(documents):
            item = cell(i, ["/clusters"])
            if item["value"] is not None:
                cluster = item["value"]
                _need(isinstance(cluster, dict) and isinstance(cluster.get("variables"), list) and isinstance(cluster.get("counts"), dict), "clusters", "旧结果聚类结构无法安全显示。")
                variables = cluster["variables"]
                _need(all(isinstance(v, str) for v in variables), "clusters/variables", "聚类变量必须是文本。")
                unknown_names = _evidence(document.data, "/clusters/variables")[0] == "unknown"
                paths = ["/clusters", "/clusters/variables"]
                if unknown_names:
                    item = cell(i, paths, value=cluster, state="unknown", display="?")
                elif variables:
                    item = cell(i, paths, value=cluster, state="known", display=", ".join(variables))
                else:
                    item = cell(i, paths, value=cluster, state="known", display=fe_no)
            else:
                item = cell(i, ["/clusters"], value=None, state="known" if _evidence(document.data, "/clusters")[0] not in ("unknown",) else "unknown", display=fe_no if _evidence(document.data, "/clusters")[0] != "unknown" else "?")
            cluster_cells.append(item)
        rows.append({"kind": "statistic", "name": "clusters", "label": cluster_label, "cells": cluster_cells})

        # 3) 观测值（千分位）
        nobs_label = "观测值" if is_zh else "Observations"
        nobs_cells = []
        for i, _document in enumerate(documents):
            item = cell(i, ["/nobs"])
            if item["state"] == "known":
                formatted_int = _format_int_comma(item["value"])
                if formatted_int is not None:
                    item["display"] = formatted_int
            nobs_cells.append(item)
        rows.append({"kind": "statistic", "name": "nobs", "label": nobs_label, "cells": nobs_cells})

        # 4) R²
        r2_label = "R²" if is_zh else "R-squared"
        r2_cells = [cell(i, ["/r2"]) for i in range(len(documents))]
        rows.append({"kind": "statistic", "name": "r2", "label": r2_label, "cells": r2_cells})

        # 5) 组内 R²（若至少有一个模型存在已知值）
        r2w_cells = [cell(i, ["/r2_within"]) for i in range(len(documents))]
        if any(c["state"] == "known" and c["value"] is not None for c in r2w_cells):
            r2w_label = "组内 R²" if is_zh else "Within R-squared"
            rows.append({"kind": "statistic", "name": "r2_within", "label": r2w_label, "cells": r2w_cells})

    # 动态方法底栏：从各模型 extra.key_stats 提取有序唯一指标行，零定制兼容所有计量方法
    key_stat_labels = []
    per_model_key_stats = []
    for document in documents:
        extra = document.data.get("extra")
        raw_ks = extra.get("key_stats") if isinstance(extra, dict) else None
        mapping = {}
        if isinstance(raw_ks, list):
            for idx, entry in enumerate(raw_ks):
                if isinstance(entry, dict):
                    lbl = entry.get("label")
                    val = entry.get("value")
                    if isinstance(lbl, str) and lbl.strip() and val is not None and str(val).strip():
                        clean_lbl = lbl.strip()
                        if clean_lbl not in mapping:
                            mapping[clean_lbl] = (idx, str(val).strip())
                        if clean_lbl not in key_stat_labels:
                            key_stat_labels.append(clean_lbl)
        per_model_key_stats.append(mapping)

    for k_idx, ks_label in enumerate(key_stat_labels):
        ks_cells = []
        for i in range(len(documents)):
            hit = per_model_key_stats[i].get(ks_label)
            if hit is None:
                ks_cells.append(cell(i, ["/coefficients/names"], value=None, state="absent", display="—"))
            else:
                item_idx, disp_val = hit
                ks_cells.append(cell(i, [f"/extra/key_stats/{item_idx}"], value=disp_val, state="known", display=disp_val))
        rows.append({"kind": "statistic", "name": f"key_stat_{k_idx}", "label": ks_label, "cells": ks_cells})

    options_out = {"precision": precision, "uncertainty": uncertainty, "stars": stars}
    if preset != "default":
        options_out["preset"] = preset

    out = {
        "schema": "killstata_regression_table",
        "version": 1,
        "options": options_out,
        "models": metadata,
        "rows": rows,
        "notes": {
            "unknown": "?",
            "absent": "—",
            "not_applicable": "n/a",
            "stars": [{"p_lt": p, "symbol": symbol} for p, symbol in _STARS] if stars else [],
            "model_metadata": "id/label/role are caller-supplied; source references do not certify provenance or scientific validity",
            "csv_text_protection": "prefix apostrophe for text whose first non-whitespace/control character is = + - @; numeric cells remain numeric",
        },
    }
    if validated_sections is not None:
        out["sections"] = validated_sections
    return out


def _filter_rows_for_indices(rows, col_indices):
    filtered = []
    i = 0
    while i < len(rows):
        row = rows[i]
        kind = row.get("kind")
        if kind == "estimate":
            est_cells = [row["cells"][idx] for idx in col_indices]
            has_next_unc = i + 1 < len(rows) and rows[i + 1].get("kind") == "uncertainty"
            if any(c.get("state") != "absent" for c in est_cells):
                filtered.append({**row, "cells": est_cells})
                if has_next_unc:
                    unc = rows[i + 1]
                    filtered.append({**unc, "cells": [unc["cells"][idx] for idx in col_indices]})
            i += 2 if has_next_unc else 1
        else:
            filtered.append({**row, "cells": [row["cells"][idx] for idx in col_indices]})
            i += 1
    return filtered


_TEX_ESCAPES = {"\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#", "_": r"\_",
                "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}", "\n": " ", "\r": " "}
_TEX_AR_F_ESCAPES = {"∞": r"\ensuremath{\infty}", "∪": r"\ensuremath{\cup}", "∅": r"\ensuremath{\emptyset}"}


def _escape_tex(value, *, ar_f=False):
    escapes = {**_TEX_ESCAPES, **_TEX_AR_F_ESCAPES} if ar_f else _TEX_ESCAPES
    out = "".join(escapes.get(c, c) for c in value)
    return out.replace("R²", r"$R^2$").replace("χ²", r"$\chi^2$").replace("χ", r"$\chi$").replace("²", r"$^2$")


def _protect_tex_row_start(line):
    return re.sub(r"^(\s*)\[", r"\1{[}", line, count=1) if line.lstrip().startswith("[") else line


def _render_single_grid(models, rows, format, *, ar_f=False, preset="default"):
    if ar_f:
        term_header = "AR-F result"
    elif preset in _ZH_PRESETS:
        term_header = "变量"
    elif preset != "default":
        term_header = "Variable"
    else:
        term_header = "Term"

    if preset == "default":
        model_headers = [m["label"] + " (" + m["role"] + ")" for m in models]
    else:
        model_headers = [m["label"] for m in models]

    headings = [term_header, *model_headers]
    grid = [(headings, [True] * len(headings))]
    for row in rows:
        _need(isinstance(row, dict) and isinstance(row.get("label"), str) and isinstance(row.get("cells"), list)
              and len(row["cells"]) == len(models), "table/rows", "表格行必须与模型列对齐。")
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

    lines = [_protect_tex_row_start(" & ".join(_escape_tex(v, ar_f=ar_f) for v in values) + r" \\") for values, _ in grid]
    if preset == "default":
        return "\\begin{tabular}{l" + "r" * len(models) + "}\n" + "\n".join(lines) + "\n\\end{tabular}\n"

    # 顶刊纯净 booktabs 三线表（无竖线 |）
    stat_start = next((idx + 1 for idx, r in enumerate(rows) if r.get("kind") == "statistic"), None)
    tex_lines = ["\\begin{tabular}{l" + "c" * len(models) + "}", "\\toprule", lines[0], "\\midrule"]
    if stat_start is not None and stat_start > 1:
        tex_lines.extend(lines[1:stat_start])
        tex_lines.append("\\midrule")
        tex_lines.extend(lines[stat_start:])
    else:
        tex_lines.extend(lines[1:])
    tex_lines.extend(["\\bottomrule", "\\end{tabular}"])
    return "\n".join(tex_lines) + "\n"


def render_regression_table(table, format):
    """三个格式只消费同一表数据；文本转义不修改原值与来源。"""
    _need(isinstance(format, str) and format in ("md", "csv", "tex"), "format", "只支持md/csv/tex。")
    _need(isinstance(table, dict) and table.get("schema") in ("killstata_regression_table", _AR_F_TABLE_SCHEMA) and table.get("version") == 1
          and isinstance(table.get("models"), list) and bool(table["models"]) and isinstance(table.get("rows"), list), "table", "需要version 1论文表。")
    ar_f = table["schema"] == _AR_F_TABLE_SCHEMA
    options = table.get("options") if isinstance(table.get("options"), dict) else {}
    preset = options.get("preset", "default")
    _need(isinstance(preset, str) and preset in REPORT_PRESETS, "table/options/preset", "不支持的期刊体例预设。")

    sections = table.get("sections")
    if sections is None:
        return _render_single_grid(table["models"], table["rows"], format, ar_f=ar_f, preset=preset)

    model_index = {m["id"]: idx for idx, m in enumerate(table["models"])}
    validated_sections = _validate_sections(sections, set(model_index))
    chunks = []

    for sec in validated_sections:
        col_indices = [model_index[mid] for mid in sec["modelIds"]]
        sec_models = [table["models"][idx] for idx in col_indices]
        sec_rows = _filter_rows_for_indices(table["rows"], col_indices)
        rendered = _render_single_grid(sec_models, sec_rows, format, ar_f=ar_f, preset=preset)
        if format == "md":
            sec_title = sec["title"].replace("\\", "\\\\").replace("|", "\\|").replace("<", "&lt;").replace(">", "&gt;")
            chunks.append(f"### {sec_title}\n\n{rendered}")
        elif format == "tex":
            safe_comment = sec["title"].replace("\r", " ").replace("\n", " ").replace("²", "^2").replace("χ", "chi")
            sec_title_tex = _escape_tex(sec["title"], ar_f=ar_f)
            chunks.append(f"% {safe_comment}\n\\subsection*{{{sec_title_tex}}}\n{rendered}")
        else:
            output = io.StringIO(newline="")
            writer = csv.writer(output, lineterminator="\n")
            sec_label = sec["title"]
            if re.match(r"^[\s\x00-\x1f\x7f-\x9f]*[=+\-@]", sec_label):
                sec_label = "'" + sec_label
            writer.writerow([f"# {sec_label}"])
            chunks.append(output.getvalue() + rendered)
    return "\n".join(chunks)
