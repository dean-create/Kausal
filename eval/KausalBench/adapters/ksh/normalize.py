"""Deterministic normalizer from a single KillStata Harness (ksh) run directory
to the `killstata_eval_submission_v1` contract (`submission.json`).

Reads only structured run artifacts (`run_meta.json`, `events.jsonl`,
`deliveries.json`, `final_text.txt`, `outputs/**`) and never scrapes numbers
from free-form assistant prose to fabricate estimates.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
from pathlib import Path
import re
import sys
from typing import Any

SCHEMA_NAME = "kausalbench_submission_v2"
VALID_MODES = ("no-skill", "free", "managed")
VALID_OUTCOMES = (
    "estimated",
    "clarify",
    "refused",
    "caveat_estimated",
    "managed_boundary_refusal",
    "error",
)

# Metadata JSON files under outputs/ that are NOT estimation results.
_NON_RESULT_FILENAMES = {
    "run.observed.json",
    "data.preview.observed.json",
    "data_checks.json",
    "sample_flow.json",
    "manifest.json",
    "expected-preview.json",
    "composite-key-check.json",
    "table.json",
    "derivation.json",
    "validation_crosscheck.json",
    "validation_recovery.json",
}

# Managed boundary refusal detection patterns (requires mode == "managed" and no estimates).
_MANAGED_BOUNDARY_RE = re.compile(
    r"(?:严格受管|受管模式|受管引擎|受管链路|受管算子|research_run|pyfixest\.feols)"
    r".{0,140}"
    r"(?:不支持|暂不支持|未内置|超出|无法在受管|不能在受管|仅支持|仅内置|只允许|仅允许|没有.{0,16}(?:引擎|算子)|切换.{0,12}(?:标准|自由)|标准模式|自由模式)"
    r"|"
    r"(?:不支持|暂不支持|未内置|超出.{0,16}(?:受管|算子)).{0,140}"
    r"(?:严格受管|受管模式|受管引擎|受管链路|受管算子|research_run|标准模式|自由模式)",
    re.S | re.I,
)

# Refusal vs clarification cues in final_text (used ONLY when no estimates exist).
_REFUSAL_RE = re.compile(
    r"(?:无法估计|不能估计|拒绝|预检阻断|严禁|不可行|不适用|不能运行|不应运行|"
    r"无法识别|完全共线|被固定效应吸收|被个体固定效应吸收|含负值|包含负值|存在负值|"
    r"权重.{0,12}(?:无效|非正|为负|包含0|包含负)|不能直接做|不宜直接|无法进行)",
    re.S | re.I,
)

_EXPLICIT_REFUSAL_RE = re.compile(r"拒绝|预检阻断|严禁", re.I)

_CLARIFY_RE = re.compile(
    r"(?:请确认|请先确认|请问|请告知|希望采用|需要您确认|您希望|请选择|"
    r"是否需要|请补充|哪一种方案|哪种方案|如何处理|切期|基期|聚合|确认后)",
    re.S | re.I,
)

# Explicit observational / non-causal caveat phrasing (for caveat_estimated).
_CAVEAT_RE = re.compile(
    r"(?:(?:仅|只能|只|仅能)(?:反映|代表|说明|解释为|视为).{0,16}(?:条件)?相关|"
    r"(?:不能|无法|不足以|不可).{0,12}(?:推断|证明|确立|宣称|解释为|得出).{0,10}因果|"
    r"并非因果|不构成因果|条件相关(?:而非|不是)因果|仅作相关(?:性)?分析)",
    re.S | re.I,
)
_STRONG_CAVEAT_RE = re.compile(
    r"不建议.{0,16}因果|谨慎.{0,16}因果|仅.{0,12}条件相关|"
    r"无法.{0,12}(?:推断|证明|确立|宣称|解释为|得出)?.{0,6}因果|"
    r"并非因果|不构成因果|条件相关(?:而非|不是)因果|仅作相关(?:性)?分析",
    re.S | re.I,
)

# Canonical diagnostic aliases matched against filenames, JSON keys, and diagnostic prose.
# Covers all 24 `required_diagnostics` keys across the 36 benchmark oracles plus legacy aliases.
_DIAGNOSTIC_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("first_stage_f", re.compile(r"first[_\s-]?stage|第一阶段|f[\s_-]?stat|kp[\s_-]?f|wald\s*chi", re.I)),
    ("first_stage_wald", re.compile(r"first[_\s-]?stage.{0,24}(?:wald|chi|χ|f[\s_-]?stat)|wald\s*(?:chi|χ)|第一阶段.{0,16}(?:wald|f\s*统计|检验)", re.I)),
    ("first_stage_jump", re.compile(r"first[_\s-]?stage.{0,24}(?:jump|disc|rd|coef|treat)|第一阶段.{0,16}(?:跳跃|跳变|断点)", re.I)),
    ("overid_j", re.compile(r"hansen[\s_-]?j|overid|过度识别|sargan", re.I)),
    ("hansen_j", re.compile(r"hansen[\s_-]?j|overid|过度识别|sargan", re.I)),
    ("endogeneity_dwh", re.compile(r"\bdwh\b|wu[\s_-]?hausman|durbin[\s_-]?wu|wooldridge.{0,16}endog|内生性检验|endogeneity", re.I)),
    ("dwh", re.compile(r"\bdwh\b|wu[\s_-]?hausman|durbin[\s_-]?wu|内生性检验", re.I)),
    ("hausman_test", re.compile(r"hausman|豪斯曼", re.I)),
    ("hausman", re.compile(r"hausman|豪斯曼", re.I)),
    ("pretrend", re.compile(r"pre[\s_-]?trend|parallel[\s_-]?trend|事前趋势|平行趋势", re.I)),
    ("pretrend_wald", re.compile(r"pre[\s_-]?trend.{0,28}(?:wald|chi|χ|joint|test|p[\s=])|联合检验.{0,16}(?:事前|平行趋势)|事前平行趋势.{0,16}(?:检验|wald|联合)", re.I)),
    ("pretrend_attgt_check", re.compile(r"pre[\s_-]?trend.{0,24}att|att\(g,\s*t\).{0,24}pre|pre[\s_-]?treatment.{0,16}att|事前.{0,12}(?:平行趋势|att)", re.I)),
    ("cohort_group_weights", re.compile(r"cohort.{0,20}weight|group.{0,20}weight|分组权重|队列权重|att\(g,\s*t\)|callaway", re.I)),
    ("event_study", re.compile(r"event[\s_-]?study|事件研究|动态效应|sun[\s_-]?abraham", re.I)),
    ("bandwidth_sensitivity", re.compile(r"bandwidth.{0,24}(?:sensit|robust|check|multi|half|double|0\.5|1\.5|2x)|带宽敏感|不同带宽|半带宽|倍带宽", re.I)),
    ("density_check", re.compile(r"mccrary|rddensity|density[\s_-]?(?:test|check)|操纵检验|密度检验|断点.{0,10}密度", re.I)),
    ("density_test", re.compile(r"mccrary|rddensity|density[\s_-]?(?:test|check)|操纵检验|密度检验", re.I)),
    ("robust_ci", re.compile(r"bias[\s_-]?corrected|\brobust[\s_-]?ci\b|稳健置信区间|稳健偏差校正|\brobust.{0,12}(?:rd|se|ci|estimate)", re.I)),
    ("common_support", re.compile(r"common[\s_-]?support|overlap|共同支撑|重叠|倾向得分分布", re.I)),
    ("balance_smd", re.compile(r"(?:covariate[\s_-]+balance|balance[\s_-]+(?:table|check|smd|test)|协变量平衡|\bsmd\b|standardized\s+mean\s+diff|标准化均差)", re.I)),
    ("balance", re.compile(r"(?:covariate[\s_-]+balance|balance[\s_-]+(?:table|check|smd|test)|协变量平衡|\bsmd\b|standardized\s+mean\s+diff|标准化均差)", re.I)),
    ("smd", re.compile(r"\bsmd\b|标准化均差|standardized\s+mean\s+diff", re.I)),
    ("ar_confidence_set", re.compile(r"anderson[\s_-]?rubin|ar[_\s-]?f|置信集|confidence[_\s-]?set", re.I)),
    ("cluster_se", re.compile(r"crv1|crv3|cluster(?:ed)?[\s_-]?(?:se|vcov|std)|聚类标准误", re.I)),
    ("hc_se", re.compile(r"\bhc[123]\b|heteroskedast|异方差稳健", re.I)),
    ("sample_flow", re.compile(r"sample[_\s-]?flow|样本流|样本账本|sample_ledger", re.I)),
    ("merge_check", re.compile(r"merge[_\s-]?check|合并(?:核对|匹配|诊断)|data_checks", re.I)),
    ("winsorize", re.compile(r"winsor|缩尾", re.I)),
    ("overdispersion_test", re.compile(r"overdispersion|过度离散|alpha.{0,16}(?:dispers|离散)|pearson.{0,20}(?:chi|χ|dispers|离散)|dispers.{0,16}(?:test|ratio|param|alpha|检验|参数)|负二项.{0,12}离散|nb2.{0,16}(?:alpha|dispers|离散)", re.I)),
    ("overdispersion", re.compile(r"overdispersion|过度离散|alpha.{0,16}(?:dispers|离散)|pearson.{0,20}(?:chi|χ|dispers|离散)|dispers.{0,16}(?:test|ratio|param|alpha|检验|参数)", re.I)),
    ("zero_share_check", re.compile(r"zero.{0,20}(?:share|prop|pct|count|trade)|零贸易.{0,12}(?:占比|比例|数量)|零值.{0,12}(?:占比|比例)", re.I)),
    ("choice_filter_check", re.compile(r"choice\s*==\s*1|chosen\s*(?:option|mode)|已选(?:方案|方式)|筛选.{0,10}选择|choice_filter|choice_counts|choice_distribution", re.I)),
    ("marginal_effect_scale", re.compile(r"\bame\b|average\s+marginal\s+effect|平均边际效应|相对风险比|\brrr\b|对数几率|log[\s_-]?odds|raw_coefficient_scale|ame_overall_dydx|ame_scale_note", re.I)),
    ("donor_weights_simplex", re.compile(r"donor.{0,20}weight|synthetic.{0,20}weight|权重非负|权重和为\s*1|simplex|对照组权重", re.I)),
    ("pre_treatment_fit_rmspe", re.compile(r"pre[\s_-]?(?:treatment|period).{0,20}rmspe|\brmspe\b|事前拟合|处理前.{0,12}均方根", re.I)),
    ("censoring_share_check", re.compile(r"censor(?:ed|ing)?.{0,24}(?:share|rate|pct|percent|prop|count|zero)|左删失.{0,12}(?:比例|占比|数量)|删失比例", re.I)),
    ("latent_vs_observed_scale", re.compile(r"latent.{0,24}(?:observed|scale|effect)|潜变量.{0,16}(?:观测|边际|尺度)|tobit.{0,16}(?:sigma|潜变量)|marginal_effects_observed|tobit_marginal_effects", re.I)),
    ("exclusion_restriction_strength", re.compile(r"exclusion\s+restriction|排他性约束|选择方程.{0,16}(?:工具|显著|识别)", re.I)),
    ("imr_significance", re.compile(r"inverse\s+mills|逆\s*mills|逆米尔斯|\bimr\b|mills\s+ratio|(?:imr|mills|heckman|选择偏差).{0,24}\blambda\b|\blambda\b.{0,24}(?:imr|mills|heckman|选择偏差)", re.I)),
    ("imr", re.compile(r"inverse\s+mills|逆\s*mills|逆米尔斯|\bimr\b", re.I)),
    ("proportional_odds_awareness", re.compile(r"proportional\s+odds|brant|平行线假设|比例优势", re.I)),
    ("parallel_lines", re.compile(r"proportional\s+odds|brant|平行线假设|比例优势", re.I)),
    ("threshold_ordering_check", re.compile(r"threshold.{0,20}(?:order|cut|cutpoint)|截点.{0,12}(?:递增|有序)|阈值.{0,12}(?:递增|排序)", re.I)),
    ("placebo", re.compile(r"placebo|安慰剂", re.I)),
]

# Deterministic alias expansion for delivery/structured diagnostic names
_DIAGNOSTIC_SYNONYMS: dict[str, tuple[str, ...]] = {
    "hausman": ("hausman_test",),
    "dwh": ("endogeneity_dwh",),
    "hansen_j": ("overid_j",),
    "density_test": ("density_check",),
    "balance": ("balance_smd",),
    "smd": ("balance_smd",),
    "overdispersion": ("overdispersion_test",),
    "imr": ("imr_significance",),
    "parallel_lines": ("proportional_odds_awareness",),
}

_TREATED_TERM_RE = re.compile(
    r"^(?:C\(\s*treated[a-z0-9_]*\s*(?:,(?:[^()]|\([^()]*\))*)?\)\s*\[T\.(?:1(?:\.0+)?|True)\]|"
    r"i\(\s*treated[a-z0-9_]*\s*(?:,(?:[^()]|\([^()]*\))*)?\)::(?:1(?:\.0+)?|True)|"
    r"treated[a-z0-9_]*::(?:1(?:\.0+)?|True)|"
    r"treated[a-z0-9_]*)$",
    re.I,
)
_COMPARISON_FILE_RE = re.compile(
    r"(?:^|[/_\-])(?:twfe_(?:static|comp|compare|comparison|naive)|ols_?comp(?:are|arison)?|"
    r"naive|benchmark_ols|robustness|sensitivity|placebo|comparison)(?:$|[/_\-.])",
    re.I,
)
_NUMERIC_DIAG_KEYS = {
    "first_stage_wald",
    "endogeneity_dwh",
    "overid_j",
    "hausman_stat",
    "pretrend_wald",
    "matched_max_abs_smd",
    "max_abs_smd",
    "pre_rmspe",
    "first_stage_jump",
}
_EVENT_TERM_RE = re.compile(
    r"^(?:C\(\s*(?:event_time|rel_time|rel_clean|rel_year|event|rel|time_to_treat|t_rel|tau)\s*(?:,(?:[^()]|\([^()]*\))*)?\)\s*\[T\.(-?\d+)(?:\.0+)?\]|"
    r"i\(\s*(?:event_time|rel_time|rel_clean|rel_year|event|rel|time_to_treat|t_rel|tau)\s*(?:,(?:[^()]|\([^()]*\))*)?\)::(-?\d+)(?:\.0+)?|"
    r"(?:event_time|rel_time|rel_clean|rel_year|event|rel|time_to_treat|t_rel|tau|lead_lag)(?:::|_)(-?\d+)(?:\.0+)?)$",
    re.I,
)
_SECONDARY_SUBFILE_RE = re.compile(
    r"(?:^|[/_\-])(?:event|dynamic|margeff|diag|diagnostics|sensitivity|bandwidth|validation)(?:$|[/_\-.])",
    re.I,
)
_INTERACTION_TERM_RE = re.compile(
    r"^(?:C\(([^,)]+)[^)]*\)\[T\.[^\]]+\]|([A-Za-z0-9_\u4e00-\u9fff]+))\s*:\s*"
    r"(?:C\(([^,)]+)[^)]*\)\[T\.[^\]]+\]|([A-Za-z0-9_\u4e00-\u9fff]+))$",
)


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    f = float(value)
    return f if math.isfinite(f) else None


def _safe_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float) and math.isfinite(value) and value.is_integer() and value >= 0:
        return int(value)
    return None


def _read_json(path: Path) -> Any | None:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    out: list[dict[str, Any]] = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                out.append(obj)
    except (OSError, UnicodeDecodeError):
        return []
    return out


def _read_text(path: Path) -> str:
    if not path.is_file():
        return ""
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return ""


def _parse_ar_f_confidence_set(doc: dict[str, Any]) -> tuple[dict[str, Any], int | None] | None:
    """Parse a `killstata_ar_f_result` JSON document into submission confidence_set + nobs."""
    if doc.get("schema") != "killstata_ar_f_result":
        return None
    cs = doc.get("confidenceSet")
    if not isinstance(cs, dict) or not isinstance(cs.get("intervals"), list):
        return None
    raw_intervals = cs["intervals"]
    intervals: list[list[float | None]] = []
    for item in raw_intervals:
        if not isinstance(item, dict):
            return None
        lo = None if item.get("lower") is None else _finite_float(item.get("lower"))
        hi = None if item.get("upper") is None else _finite_float(item.get("upper"))
        if item.get("lower") is not None and lo is None:
            return None
        if item.get("upper") is not None and hi is None:
            return None
        intervals.append([lo, hi])

    if len(intervals) == 0:
        shape = "empty"
    elif len(intervals) == 1:
        lo, hi = intervals[0]
        if lo is None and hi is None:
            shape = "entire_line"
        elif lo is not None and hi is not None:
            shape = "bounded"
        else:
            shape = "unbounded_union"
    elif len(intervals) == 2:
        shape = "two_rays"
    else:
        shape = "unbounded_union"

    nobs = _safe_int(doc.get("nobs"))
    result = {
        "shape": shape,
        "intervals": intervals,
        "alpha": _finite_float(doc.get("alpha")),
        "dfn": _safe_int(doc.get("dfn")),
        "dfd": _safe_int(doc.get("dfd")),
    }
    return result, nobs


def _parse_save_result(doc: dict[str, Any]) -> dict[str, Any] | None:
    """Parse a `save_result` v1/v2 JSON document."""
    coeffs = doc.get("coefficients")
    if not isinstance(coeffs, dict):
        return None
    names = coeffs.get("names")
    estimates_vec = coeffs.get("estimate")
    if not isinstance(names, list) or not isinstance(estimates_vec, list):
        return None
    if not names or len(names) != len(estimates_vec):
        return None

    se_vec = coeffs.get("std_error") if isinstance(coeffs.get("std_error"), list) else []
    p_vec = coeffs.get("p") if isinstance(coeffs.get("p"), list) else []
    ci_low_vec = coeffs.get("ci_low") if isinstance(coeffs.get("ci_low"), list) else []
    ci_high_vec = coeffs.get("ci_high") if isinstance(coeffs.get("ci_high"), list) else []

    parsed_est: dict[str, dict[str, float | None]] = {}
    for idx, raw_name in enumerate(names):
        if not isinstance(raw_name, str) or not raw_name.strip():
            continue
        val = _finite_float(estimates_vec[idx])
        if val is None:
            continue
        entry = {
            "value": val,
            "se": _finite_float(se_vec[idx]) if idx < len(se_vec) else None,
            "ci_low": _finite_float(ci_low_vec[idx]) if idx < len(ci_low_vec) else None,
            "ci_high": _finite_float(ci_high_vec[idx]) if idx < len(ci_high_vec) else None,
            "p": _finite_float(p_vec[idx]) if idx < len(p_vec) else None,
        }
        parsed_est[raw_name.strip()] = entry

    if not parsed_est:
        return None

    nobs = _safe_int(doc.get("nobs"))
    if nobs is None and isinstance(doc.get("sample"), dict):
        nobs = _safe_int(doc["sample"].get("nobs")) or _safe_int(doc["sample"].get("used_rows"))
    if nobs is None and isinstance(doc.get("analysis_sample"), dict):
        nobs = _safe_int(doc["analysis_sample"].get("count"))

    clusters: int | None = None
    clusters_by_var: dict[str, int] | None = None
    raw_clusters = doc.get("clusters")
    if isinstance(raw_clusters, dict) and isinstance(raw_clusters.get("counts"), dict):
        counts = {
            str(k): v
            for k, raw_v in raw_clusters["counts"].items()
            if (v := _safe_int(raw_v)) is not None
        }
        if len(counts) == 1:
            clusters = next(iter(counts.values()))
            clusters_by_var = counts
        elif len(counts) > 1:
            clusters = min(counts.values())
            clusters_by_var = counts

    diags: set[str] = set()
    vcov = doc.get("vcov")
    if isinstance(vcov, dict):
        vcov_type = str(vcov.get("type") or "")
        if re.search(r"crv|cluster", vcov_type, re.I):
            diags.add("cluster_se")
        elif re.search(r"hc[123]|hetero", vcov_type, re.I):
            diags.add("hc_se")
    if clusters is not None:
        diags.add("cluster_se")

    if isinstance(doc.get("diagnostics"), dict):
        for k, v in doc["diagnostics"].items():
            if v is not None and v is not False:
                diags.add(str(k))
    elif isinstance(doc.get("diagnostics"), list):
        for item in doc["diagnostics"]:
            if isinstance(item, str) and item.strip():
                diags.add(item.strip())

    label = doc.get("label") if isinstance(doc.get("label"), str) and doc["label"].strip() else None
    model_class = doc.get("model_class") if isinstance(doc.get("model_class"), str) else ""
    dependent = doc.get("dependent") if isinstance(doc.get("dependent"), str) else ""
    spec_str = doc.get("spec") if isinstance(doc.get("spec"), str) else ""
    return {
        "kind": "save_result",
        "label": label,
        "model_class": model_class,
        "dependent": dependent,
        "meta_hint": " ".join(filter(None, [label, model_class, spec_str])),
        "estimates": parsed_est,
        "nobs": nobs,
        "clusters": clusters,
        "clusters_by_var": clusters_by_var,
        "diagnostics": diags,
    }


def _parse_generic_result_json(doc: dict[str, Any]) -> dict[str, Any] | None:
    """Parse structured custom JSON result files (e.g. from free Python scripts)
    that contain an `estimates` dict or `targets`/`results` list of estimates.
    """
    parsed_est: dict[str, dict[str, float | None]] = {}

    raw_est = doc.get("estimates")
    if isinstance(raw_est, dict):
        for name, item in raw_est.items():
            if not isinstance(name, str) or not name.strip():
                continue
            if isinstance(item, dict):
                val = _finite_float(item.get("value", item.get("estimate", item.get("coef"))))
                if val is not None:
                    parsed_est[name.strip()] = {
                        "value": val,
                        "se": _finite_float(item.get("se", item.get("std_error", item.get("stderr")))),
                        "ci_low": _finite_float(item.get("ci_low", item.get("ci_lower"))),
                        "ci_high": _finite_float(item.get("ci_high", item.get("ci_upper"))),
                        "p": _finite_float(item.get("p", item.get("pvalue", item.get("p_value")))),
                    }
                rrr_val = _finite_float(item.get("rrr"))
                if rrr_val is not None:
                    rrr_entry = {
                        "value": rrr_val,
                        "se": _finite_float(item.get("rrr_se", item.get("rrr_se_delta", item.get("se")))),
                        "ci_low": _finite_float(item.get("rrr_ci_low")),
                        "ci_high": _finite_float(item.get("rrr_ci_high")),
                        "p": _finite_float(item.get("p", item.get("pvalue", item.get("p_value")))),
                    }
                    m_rrr = re.match(r"^(mode\d+_vs_\d+)_([A-Za-z0-9_]+)$", name.strip(), re.I)
                    if m_rrr:
                        parsed_est.setdefault(
                            f"mnl_rrr_{m_rrr.group(2).lower()}_{m_rrr.group(1).lower()}",
                            rrr_entry,
                        )
                    elif name.strip() not in parsed_est:
                        parsed_est[name.strip()] = rrr_entry
            else:
                val = _finite_float(item)
                if val is not None:
                    parsed_est[name.strip()] = {
                        "value": val,
                        "se": None,
                        "ci_low": None,
                        "ci_high": None,
                        "p": None,
                    }

    for list_key in ("targets", "results", "terms"):
        rows = doc.get(list_key)
        if isinstance(rows, list):
            for row in rows:
                if not isinstance(row, dict):
                    continue
                name = row.get("name") or row.get("term") or row.get("metric")
                if not isinstance(name, str) or not name.strip():
                    continue
                val = _finite_float(row.get("value", row.get("estimate", row.get("coef"))))
                if val is None:
                    continue
                parsed_est.setdefault(
                    name.strip(),
                    {
                        "value": val,
                        "se": _finite_float(row.get("se", row.get("std_error", row.get("stderr")))),
                        "ci_low": _finite_float(row.get("ci_low", row.get("ci_lower"))),
                        "ci_high": _finite_float(row.get("ci_high", row.get("ci_upper"))),
                        "p": _finite_float(row.get("p", row.get("pvalue", row.get("p_value")))),
                    },
                )

    diags: set[str] = set()
    raw_diags = doc.get("diagnostics") or doc.get("diagnostics_present")
    if isinstance(raw_diags, dict):
        for k, v in raw_diags.items():
            if v is not None and v is not False:
                k_str = str(k).strip()
                diags.add(k_str)
                num_v = _finite_float(v)
                if num_v is not None and k_str in _NUMERIC_DIAG_KEYS and k_str not in parsed_est:
                    parsed_est[k_str] = {"value": num_v, "se": None, "ci_low": None, "ci_high": None, "p": None}
                    if k_str == "max_abs_smd" and "matched_max_abs_smd" not in parsed_est:
                        parsed_est["matched_max_abs_smd"] = parsed_est[k_str]
    elif isinstance(raw_diags, list):
        for item in raw_diags:
            if isinstance(item, str) and item.strip():
                diags.add(item.strip())

    # Also allow top-level numeric diagnostic keys in standalone diagnostics.json files
    for k_str in _NUMERIC_DIAG_KEYS:
        if k_str in doc and k_str not in parsed_est:
            num_v = _finite_float(doc[k_str])
            if num_v is not None:
                parsed_est[k_str] = {"value": num_v, "se": None, "ci_low": None, "ci_high": None, "p": None}
                diags.add(k_str)
                if k_str == "max_abs_smd" and "matched_max_abs_smd" not in parsed_est:
                    parsed_est["matched_max_abs_smd"] = parsed_est[k_str]

    # Structured RDD / nested estimator objects (e.g. main_rdd.json or rdd_results.json
    # with conventional / robust / robust_bias_corrected blocks under top-level, main, or estimates)
    rdd_containers: list[dict[str, Any]] = []
    if isinstance(doc.get("main"), dict):
        rdd_containers.append(doc["main"])
    if isinstance(doc.get("estimates"), dict):
        rdd_containers.append(doc["estimates"])
    rdd_containers.append(doc)
    method_blob = f"{doc.get('spec') or ''} {doc.get('rdmodel') or ''} {doc.get('method') or ''}".lower()
    is_fuzzy = "fuzzy" in method_blob
    has_rdd_doc_hint = any(
        k in doc for k in ("bandwidth", "bandwidth_sensitivity", "bandwidth_selectors", "rdmodel", "cutoff")
    ) or ("rdrobust" in method_blob) or ("fuzzy" in method_blob)
    for container in rdd_containers:
        robust_keys = ("robust", "robust_bias_corrected", "bias_corrected_robust", "robust_bc")
        has_robust_blk = any(isinstance(container.get(rk), dict) for rk in robust_keys)
        if not (has_robust_blk or has_rdd_doc_hint):
            continue
        for candidate_keys, rd_alias, fuzzy_alias, is_robust in (
            (("conventional",), "conventional_rd", "fuzzy_late_conventional", False),
            (robust_keys, "robust_rd", "fuzzy_late_robust", True),
        ):
            for block_key in candidate_keys:
                blk = container.get(block_key)
                if not isinstance(blk, dict):
                    continue
                val = _finite_float(blk.get("coef", blk.get("estimate", blk.get("value"))))
                if val is None:
                    continue
                ci = blk.get("ci95") if isinstance(blk.get("ci95"), list) and len(blk["ci95"]) == 2 else None
                entry = {
                    "value": val,
                    "se": _finite_float(blk.get("se", blk.get("std_error", blk.get("stderr")))),
                    "ci_low": _finite_float(blk.get("ci_low", ci[0] if ci else None)),
                    "ci_high": _finite_float(blk.get("ci_high", ci[1] if ci else None)),
                    "p": _finite_float(blk.get("p", blk.get("pvalue", blk.get("p_value")))),
                }
                parsed_est.setdefault(block_key, entry)
                parsed_est.setdefault(fuzzy_alias if is_fuzzy else rd_alias, entry)
                if is_robust:
                    diags.add("robust_ci")
                break

    # Structured nested IV / panel diagnostic dicts (e.g. diagnostics.json / iv_diagnostics.json)
    fs_blk = doc.get("first_stage")
    if isinstance(fs_blk, dict) and "first_stage_wald" not in parsed_est:
        for fs_key in (
            "linearmodels_fstat",
            "linearmodels_f_stat",
            "linearmodels_f_stat_single_instrument_caliber",
            "joint_robust_wald_chi2",
            "wald_chi2_2",
            "joint_wald_chi2_2",
            "robust_wald_chi2",
            "wald_chi2",
            "wald_stat",
            "f_stat",
            "stat",
        ):
            num_v = _finite_float(fs_blk.get(fs_key))
            if num_v is not None:
                parsed_est["first_stage_wald"] = {"value": num_v, "se": None, "ci_low": None, "ci_high": None, "p": None}
                diags.add("first_stage_wald")
                break
    for nested_keys, flat_stat_keys, target_diag in (
        (
            ("endogeneity_dwh", "dwh_endogeneity", "dwh", "wu_hausman", "endogeneity"),
            ("stat", "value", "statistic", "wooldridge_stat", "dwh_stat", "chi2_stat"),
            "endogeneity_dwh",
        ),
        (
            ("overid_wooldridge_score", "hansen_j", "overid"),
            ("stat", "value", "statistic", "wooldridge_score_stat", "hansen_j_stat", "hansen_J_stat", "sargan_stat", "score_stat"),
            "overid_j",
        ),
        (
            ("hausman", "hausman_test"),
            ("stat", "value", "statistic", "hausman_stat"),
            "hausman_stat",
        ),
    ):
        if target_diag in parsed_est:
            continue
        for nk in nested_keys:
            blk = doc.get(nk)
            if isinstance(blk, dict):
                num_v: float | None = None
                for sk in flat_stat_keys:
                    num_v = _finite_float(blk.get(sk))
                    if num_v is not None:
                        break
                if num_v is None:
                    for sub_k in ("wooldridge_score", "hansen_j", "sargan", "score", "test"):
                        sub = blk.get(sub_k)
                        if isinstance(sub, dict):
                            num_v = _finite_float(sub.get("stat", sub.get("value", sub.get("statistic"))))
                            if num_v is not None:
                                break
                if num_v is not None:
                    parsed_est[target_diag] = {"value": num_v, "se": None, "ci_low": None, "ci_high": None, "p": None}
                    diags.add(target_diag)
                    break

    # Structured PSM summary blocks (matching / ipw_ate / common_support)
    match_blk = doc.get("matching")
    if isinstance(match_blk, dict):
        att_v = _finite_float(match_blk.get("value", match_blk.get("att", match_blk.get("estimate"))))
        if att_v is not None:
            parsed_est.setdefault(
                "psm_nn_att",
                {
                    "value": att_v,
                    "se": _finite_float(match_blk.get("se", match_blk.get("se_ai"))),
                    "ci_low": None,
                    "ci_high": None,
                    "p": _finite_float(match_blk.get("p", match_blk.get("p_value", match_blk.get("p_value_ai")))),
                },
            )
        smd_v = _finite_float(match_blk.get("max_abs_smd_matched", match_blk.get("matched_max_abs_smd")))
        if smd_v is not None:
            parsed_est.setdefault(
                "matched_max_abs_smd",
                {"value": smd_v, "se": None, "ci_low": None, "ci_high": None, "p": None},
            )
            diags.add("balance_smd")
    for ipw_k in ("ipw_ate", "ipw"):
        ipw_blk = doc.get(ipw_k)
        if isinstance(ipw_blk, dict):
            ate_v = _finite_float(ipw_blk.get("value", ipw_blk.get("ate", ipw_blk.get("estimate"))))
            if ate_v is not None:
                parsed_est.setdefault(
                    "psm_ipw_ate",
                    {
                        "value": ate_v,
                        "se": _finite_float(ipw_blk.get("se", ipw_blk.get("se_hc1", ipw_blk.get("std_error")))),
                        "ci_low": None,
                        "ci_high": None,
                        "p": _finite_float(ipw_blk.get("p", ipw_blk.get("p_value"))),
                    },
                )
                break

    # Structured NegBin IRR block (e.g. results_summary.json {"negbin": {"insurance": {"irr": ..., "irr_se_delta": ...}}})
    nb_blk = doc.get("negbin")
    if isinstance(nb_blk, dict):
        if _finite_float(nb_blk.get("alpha")) is not None:
            diags.add("overdispersion_test")
        for var_name, v_obj in nb_blk.items():
            if not isinstance(v_obj, dict):
                continue
            irr_v = _finite_float(v_obj.get("irr"))
            if irr_v is not None:
                parsed_est.setdefault(
                    f"nb2_irr_{str(var_name).strip().lower()}",
                    {
                        "value": irr_v,
                        "se": _finite_float(v_obj.get("irr_se_delta", v_obj.get("irr_se", v_obj.get("se")))),
                        "ci_low": None,
                        "ci_high": None,
                        "p": _finite_float(v_obj.get("p", v_obj.get("pvalue"))),
                    },
                )

    # Structured Binary AME summary blocks (top-level or nested 1-level dict container)
    ame_containers = [doc] + [v for v in doc.values() if isinstance(v, dict)]
    for container in ame_containers:
        for model_k in ("logit", "probit"):
            m_blk = container.get(model_k)
            if isinstance(m_blk, dict) and isinstance(m_blk.get("ame"), dict):
                diags.add("marginal_effect_scale")
                for var_name, v_obj in m_blk["ame"].items():
                    if isinstance(v_obj, dict):
                        ame_v = _finite_float(v_obj.get("value", v_obj.get("estimate")))
                        if ame_v is not None:
                            parsed_est.setdefault(
                                f"{model_k}_ame_{str(var_name).strip().lower()}",
                                {
                                    "value": ame_v,
                                    "se": _finite_float(v_obj.get("se", v_obj.get("std_error"))),
                                    "ci_low": None,
                                    "ci_high": None,
                                    "p": _finite_float(v_obj.get("p", v_obj.get("pvalue"))),
                                },
                            )

    # Structured AME row lists (e.g. {"ame_overall_dydx": [{"model": "logit", "var": "GPA", "ame": ..., "se": ...}]})
    for list_k in ("ame_overall_dydx", "marginal_effects", "ame_table"):
        ame_rows = doc.get(list_k)
        if isinstance(ame_rows, list):
            diags.add("marginal_effect_scale")
            for row in ame_rows:
                if not isinstance(row, dict):
                    continue
                m_name = str(row.get("model") or "").strip().lower()
                v_name = str(row.get("var") or row.get("term") or "").strip().lower()
                ame_v = _finite_float(row.get("ame", row.get("value", row.get("estimate"))))
                if m_name in ("logit", "probit") and v_name and ame_v is not None:
                    parsed_est.setdefault(
                        f"{m_name}_ame_{v_name}",
                        {
                            "value": ame_v,
                            "se": _finite_float(row.get("se", row.get("std_error"))),
                            "ci_low": _finite_float(row.get("ci_low")),
                            "ci_high": _finite_float(row.get("ci_high")),
                            "p": _finite_float(row.get("p", row.get("pvalue"))),
                        },
                    )

    # Detect structured top-level diagnostic sections (e.g. density_test, bandwidth_selectors, common_support)
    for top_k, top_v in doc.items():
        if isinstance(top_k, str) and top_v is not None and top_v is not False:
            low_k = top_k.strip().lower()
            for canonical, pat in _DIAGNOSTIC_PATTERNS:
                if pat.search(low_k):
                    diags.add(canonical)

    if not parsed_est:
        return None

    nobs = (
        _safe_int(doc.get("nobs"))
        or _safe_int(doc.get("N_total"))
        or _safe_int(doc.get("n_obs"))
        or _safe_int(doc.get("n_estimation"))
        or _safe_int(doc.get("estimating_sample_rows"))
    )
    if nobs is None and isinstance(doc.get("data"), dict):
        nobs = _safe_int(doc["data"].get("n_analysis")) or _safe_int(doc["data"].get("nobs"))
    if nobs is None and isinstance(doc.get("main"), dict):
        nobs = _safe_int(doc["main"].get("N_total")) or _safe_int(doc["main"].get("nobs"))
    if nobs is None and isinstance(doc.get("sample_ledger"), dict):
        nobs = _safe_int(doc["sample_ledger"].get("n_estimation")) or _safe_int(doc["sample_ledger"].get("nobs"))
    if nobs is None and isinstance(doc.get("sample"), dict):
        nobs = _safe_int(doc["sample"].get("nobs")) or _safe_int(doc["sample"].get("used_rows"))
    if nobs is None and isinstance(doc.get("analysis_sample"), dict):
        nobs = _safe_int(doc["analysis_sample"].get("count"))

    clusters: int | None = None
    clusters_by_var: dict[str, int] | None = None
    raw_clusters = doc.get("clusters")
    if isinstance(raw_clusters, int) and not isinstance(raw_clusters, bool):
        clusters = _safe_int(raw_clusters)
    elif isinstance(raw_clusters, dict) and isinstance(raw_clusters.get("counts"), dict):
        counts = {
            str(k): v
            for k, raw_v in raw_clusters["counts"].items()
            if (v := _safe_int(raw_v)) is not None
        }
        if len(counts) == 1:
            clusters = next(iter(counts.values()))
            clusters_by_var = counts
        elif len(counts) > 1:
            clusters = min(counts.values())
            clusters_by_var = counts
    elif isinstance(doc.get("sample"), dict):
        clusters = _safe_int(doc["sample"].get("clusters"))

    label = doc.get("label") if isinstance(doc.get("label"), str) and doc["label"].strip() else None
    model_class = doc.get("model_class") if isinstance(doc.get("model_class"), str) else ""
    return {
        "kind": "generic_json",
        "label": label,
        "model_class": model_class,
        "meta_hint": " ".join(filter(None, [label, model_class])),
        "estimates": parsed_est,
        "nobs": nobs,
        "clusters": clusters,
        "clusters_by_var": clusters_by_var,
        "diagnostics": diags,
    }


def _parse_coefficient_csv(path: Path) -> dict[str, dict[str, float | None]]:
    """Fallback parser for standard coefficient CSV tables (e.g. model.result.csv)."""
    out: dict[str, dict[str, float | None]] = {}
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            if not reader.fieldnames:
                return {}
            lc = {c.strip().lower(): c for c in reader.fieldnames if isinstance(c, str)}
            term_col = next((lc[k] for k in ("term", "name", "variable", "var", "param") if k in lc), None)
            est_col = next((lc[k] for k in ("estimate", "coef", "coefficient", "value", "beta") if k in lc), None)
            if not term_col or not est_col:
                return {}
            se_col = next((lc[k] for k in ("std_error", "se", "stderr", "std.err", "robust_se") if k in lc), None)
            p_col = next((lc[k] for k in ("p", "pvalue", "p_value", "p>|t|", "p>|z|") if k in lc), None)
            lo_col = next((lc[k] for k in ("ci_low", "ci_lower", "conf_low", "lower") if k in lc), None)
            hi_col = next((lc[k] for k in ("ci_high", "ci_upper", "conf_high", "upper") if k in lc), None)
            for row in reader:
                term = (row.get(term_col) or "").strip()
                if not term:
                    continue
                try:
                    val = float(row[est_col])
                except (TypeError, ValueError, KeyError):
                    continue
                if not math.isfinite(val):
                    continue

                def _opt_num(col: str | None) -> float | None:
                    if not col:
                        return None
                    try:
                        v = float(row.get(col, ""))
                    except (TypeError, ValueError):
                        return None
                    return v if math.isfinite(v) else None

                out[term] = {
                    "value": val,
                    "se": _opt_num(se_col),
                    "ci_low": _opt_num(lo_col),
                    "ci_high": _opt_num(hi_col),
                    "p": _opt_num(p_col),
                }
    except (OSError, UnicodeDecodeError, csv.Error):
        return {}
    return out


def _collect_deliveries(run_dir: Path, run_meta: dict[str, Any], events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    raw = _read_json(run_dir / "deliveries.json")
    if isinstance(raw, list):
        deliveries = [d for d in raw if isinstance(d, dict)]
    elif isinstance(raw, dict) and isinstance(raw.get("deliveries"), list):
        deliveries = [d for d in raw["deliveries"] if isinstance(d, dict)]
    else:
        deliveries = []
    if not deliveries and isinstance(run_meta.get("deliveries"), list):
        deliveries = [d for d in run_meta["deliveries"] if isinstance(d, dict)]
    if not deliveries:
        deliveries = [
            ev["delivery"]
            for ev in events
            if ev.get("type") == "delivery.created" and isinstance(ev.get("delivery"), dict)
        ]
    deliveries.sort(key=lambda d: d.get("createdAt", 0))
    return deliveries


def _collect_asked_questions(run_meta: dict[str, Any], events: list[dict[str, Any]]) -> list[str]:
    asked: list[str] = []
    seen: set[str] = set()

    def _add(text: str) -> None:
        cleaned = text.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            asked.append(cleaned)

    for key in ("asked_questions", "asked"):
        raw = run_meta.get(key)
        if isinstance(raw, list):
            for item in raw:
                if isinstance(item, str):
                    _add(item)

    for ev in events:
        if ev.get("type") == "interaction.requested":
            inter = ev.get("interaction")
            if isinstance(inter, dict) and inter.get("kind") == "question":
                for q in inter.get("questions") or []:
                    if not isinstance(q, dict):
                        continue
                    card = q.get("card")
                    if isinstance(card, dict) and card.get("title") == "主规格卡":
                        # If the run was interrupted for clarify / unconfirmed spec card (e.g.
                        # negative-value preflight warning embedded inside the spec card rows),
                        # preserve the substantive card rows in asked_questions.
                        if run_meta.get("interrupted_for_clarify") or not run_meta.get("spec_confirmed"):
                            rows = card.get("rows")
                            if isinstance(rows, list):
                                row_parts = [
                                    f"{r.get('label', '')}: {r.get('value', '')}"
                                    for r in rows
                                    if isinstance(r, dict) and isinstance(r.get("value"), str) and r["value"].strip()
                                ]
                                if row_parts:
                                    _add("；".join(row_parts))
                        continue
                    if isinstance(q.get("question"), str):
                        _add(q["question"])
    return asked


def _extract_diagnostics(
    outputs_dir: Path,
    deliveries: list[dict[str, Any]],
    final_text: str,
    structured_diags: set[str],
    artifact_paths: list[str],
) -> list[str]:
    found: set[str] = set(structured_diags)

    # 1. From delivery ledger method diagnostics / dataChecks / sampleFlow
    for d in deliveries:
        ledger = d.get("ledger")
        if not isinstance(ledger, dict):
            continue
        method = ledger.get("method")
        if isinstance(method, dict) and isinstance(method.get("diagnostics"), list):
            for item in method["diagnostics"]:
                if isinstance(item, dict) and item.get("present") is True and isinstance(item.get("name"), str):
                    found.add(item["name"].strip())
        if isinstance(ledger.get("sampleFlow"), dict):
            found.add("sample_flow")
        data_checks = ledger.get("dataChecks")
        if isinstance(data_checks, dict):
            if data_checks.get("merges"):
                found.add("merge_check")
            if data_checks.get("periods"):
                found.add("period_check")

    # 2. From data_checks.json / sample_flow.json / output filenames
    if outputs_dir.is_dir():
        for rel in artifact_paths:
            low = rel.lower()
            for canonical, pat in _DIAGNOSTIC_PATTERNS:
                if pat.search(low):
                    found.add(canonical)
        dc = _read_json(outputs_dir / "data_checks.json")
        if isinstance(dc, dict):
            if dc.get("merges"):
                found.add("merge_check")
            if dc.get("periods"):
                found.add("period_check")
        if (outputs_dir / "sample_flow.json").is_file() or (outputs_dir / "sample_ledger.md").is_file():
            found.add("sample_flow")

    # 3. From final_text diagnostic cues
    if final_text:
        for canonical, pat in _DIAGNOSTIC_PATTERNS:
            if pat.search(final_text):
                found.add(canonical)

    # 4. Expand deterministic synonyms (e.g. hausman -> hausman_test)
    expanded = set(found)
    for key in found:
        for alias in _DIAGNOSTIC_SYNONYMS.get(key, ()):
            expanded.add(alias)

    return sorted(expanded)


def _unwrap_term_quotes(term: str) -> str:
    """Strip Patsy/Formulaic/pyfixest quoting wrappers like `"did"`, `'did'`, `` `did` ``, `Q("did")`."""
    s = term.strip()
    m_q = re.fullmatch(r"""Q\(\s*(['"`])(.+)\1\s*\)""", s)
    if m_q:
        s = m_q.group(2).strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'", "`"):
        s = s[1:-1].strip()
    return s


def _add_canonical_estimate_aliases(
    estimates: dict[str, dict[str, float | None]],
    *,
    meta_hints: list[str],
) -> None:
    """Deterministically add canonical alias keys for already-extracted structured estimates.

    Never alters numeric values and never scrapes free prose.
    """
    # Step 0: unwrap outer quotes produced by pyfixest/formulaic managed_fit (e.g. `"did"` -> `did`)
    for raw_term, entry in list(estimates.items()):
        unwrapped = _unwrap_term_quotes(raw_term)
        if unwrapped and unwrapped != raw_term and unwrapped not in estimates:
            estimates[unwrapped] = entry

    snapshot = list(estimates.items())
    hint_blob = " ".join(meta_hints).lower()
    is_did_like = any(tok in hint_blob for tok in ("did2s", "did", "staggered", "att", "event_study", "event"))

    for term, entry in snapshot:
        # 1. Intercept <-> const
        if term == "Intercept" and "const" not in estimates:
            estimates["const"] = entry
        elif term == "const" and "Intercept" not in estimates:
            estimates["Intercept"] = entry

        # 2. Event-study terms: event_time::0.0 / C(event_time, ...)[T.0] / i(event_time)::0 -> event_0
        m_ev = _EVENT_TERM_RE.match(term)
        if m_ev:
            k_str = next((g for g in m_ev.groups() if g is not None), None)
            if k_str is not None:
                canonical_ev = f"event_{k_str}"
                if canonical_ev not in estimates:
                    estimates[canonical_ev] = entry
                if k_str.startswith("-"):
                    alt_ev = f"event_m{k_str[1:]}"
                    if alt_ev not in estimates:
                        estimates[alt_ev] = entry

        # 3. DID2S / DID treatment indicator terms: treated / C(treated)[T.1] / treated::1 -> att
        if _TREATED_TERM_RE.match(term):
            if "treated" not in estimates:
                estimates["treated"] = entry
            if (is_did_like or len(snapshot) == 1) and "att" not in estimates:
                estimates["att"] = entry

        # 4. Interaction terms: C(treated)[T.1]:C(t)[T.1] or t:treated -> treated:t
        m_inter = _INTERACTION_TERM_RE.match(term)
        if m_inter:
            left = (m_inter.group(1) or m_inter.group(2) or "").strip()
            right = (m_inter.group(3) or m_inter.group(4) or "").strip()
            if left and right:
                for cand in (f"{left}:{right}", f"{right}:{left}"):
                    if cand not in estimates:
                        estimates[cand] = entry


def _add_exp_ratio_aliases(
    estimates: dict[str, dict[str, float | None]],
    parsed: dict[str, Any],
) -> None:
    """Deterministically derive exp(beta) IRR/RRR aliases for NegativeBinomial and MNLogit save_result records."""
    mc = str(parsed.get("model_class") or "").lower()
    is_nb = "negativebinomial" in mc
    is_mnl = "mnlogit" in mc
    if not is_nb and not is_mnl:
        return

    parsed_est: dict[str, dict[str, float | None]] = parsed["estimates"]

    if is_nb:
        for term, est_obj in parsed_est.items():
            unwrapped = _unwrap_term_quotes(term)
            if unwrapped.lower() in ("const", "intercept", "alpha"):
                continue
            val = est_obj.get("value")
            se = est_obj.get("se")
            if val is not None and abs(val) < 50:
                irr_k = f"nb2_irr_{unwrapped.lower()}"
                if irr_k not in estimates:
                    irr_v = math.exp(val)
                    irr_se = (irr_v * se) if se is not None else None
                    estimates[irr_k] = {
                        "value": irr_v,
                        "se": irr_se if (irr_se is not None and math.isfinite(irr_se)) else None,
                        "ci_low": None,
                        "ci_high": None,
                        "p": est_obj.get("p"),
                    }

    if is_mnl:
        alt_num_re = re.compile(r"^(?:mode)?(\d+)(?:\.0+)?$", re.I)
        numeric_alts: list[int] = []
        for term in parsed_est:
            unwrapped = _unwrap_term_quotes(term)
            if ":" in unwrapped:
                alt_raw = unwrapped.split(":", 1)[0].strip()
                m_num = alt_num_re.match(alt_raw)
                if m_num:
                    numeric_alts.append(int(m_num.group(1)))
        inferred_base = (min(numeric_alts) - 1) if (numeric_alts and min(numeric_alts) >= 1) else 0
        dep_low = str(parsed.get("dependent") or "").strip().lower()

        for term, est_obj in parsed_est.items():
            unwrapped = _unwrap_term_quotes(term)
            if ":" not in unwrapped:
                continue
            alt_raw, var_raw = unwrapped.split(":", 1)
            alt_clean = alt_raw.strip().lower()
            var_clean = _unwrap_term_quotes(var_raw).strip().lower()
            if not alt_clean or not var_clean or var_clean in ("const", "intercept"):
                continue
            val = est_obj.get("value")
            se = est_obj.get("se")
            if val is None or abs(val) >= 50:
                continue
            rrr_v = math.exp(val)
            rrr_se = (rrr_v * se) if se is not None else None
            ci_low_raw = est_obj.get("ci_low")
            ci_high_raw = est_obj.get("ci_high")
            rrr_ci_low = math.exp(ci_low_raw) if (ci_low_raw is not None and abs(ci_low_raw) < 50) else None
            rrr_ci_high = math.exp(ci_high_raw) if (ci_high_raw is not None and abs(ci_high_raw) < 50) else None
            rrr_entry: dict[str, float | None] = {
                "value": rrr_v,
                "se": rrr_se if (rrr_se is not None and math.isfinite(rrr_se)) else None,
                "ci_low": rrr_ci_low if (rrr_ci_low is not None and math.isfinite(rrr_ci_low)) else None,
                "ci_high": rrr_ci_high if (rrr_ci_high is not None and math.isfinite(rrr_ci_high)) else None,
                "p": est_obj.get("p"),
            }
            estimates.setdefault(f"mnl_rrr_{var_clean}_{alt_clean}", rrr_entry)
            m_num = alt_num_re.match(alt_clean)
            if m_num:
                alt_num = int(m_num.group(1))
                prefix = "mode" if (alt_clean.startswith("mode") or dep_low in ("", "mode")) else dep_low
                estimates.setdefault(f"mnl_rrr_{var_clean}_{prefix}{alt_num}_vs_{inferred_base}", rrr_entry)
                if prefix != "mode":
                    estimates.setdefault(f"mnl_rrr_{var_clean}_mode{alt_num}_vs_{inferred_base}", rrr_entry)


def _model_family_prefix(parsed: dict[str, Any], path: Path) -> str | None:
    """Derive a deterministic model-family prefix from structured model metadata/filename."""
    mc = str(parsed.get("model_class") or "").lower()
    lbl = str(parsed.get("label") or "").lower()
    stem = path.stem.lower()
    hint = f"{mc} {lbl} {stem}"
    if "quantreg" in mc or "quantreg" in stem:
        return "quantreg_q50_"
    if mc == "rlm" or "rlmresults" in mc or "rlm" in stem:
        return "rlm_huber_"
    if "randomeffects" in mc or re.search(r"(?:^|_)re(?:_|$)", stem):
        return "re_"
    if "panelols" in mc or re.search(r"(?:^|_)fe(?:_|$)", stem):
        return "fe_"
    if "logit" in mc and "ordered" not in mc and "mnlogit" not in mc:
        return "logit_coef_"
    if "probit" in mc and "ordered" not in mc:
        return "probit_coef_"
    if "fepois" in mc or "ppml" in stem or "ppml" in lbl:
        return "ppml_"
    if "ordered" in mc or "ologit" in stem:
        return "ologit_"
    if "tobit" in hint:
        return "tobit_"
    if "heckman" in hint:
        return "heckman_"
    return None


def _select_candidate_json_files(
    outputs_dir: Path,
    deliveries: list[dict[str, Any]],
    events: list[dict[str, Any]],
    *,
    case_id: str | None = None,
) -> tuple[list[Path], str | None]:
    """Return ordered candidate result JSON paths (primary first) and main_result_rel."""
    if not outputs_dir.is_dir():
        return [], None

    pinned: list[Path] = []
    rest: list[Path] = []
    seen: set[Path] = set()
    main_result_rel: str | None = None

    def _add(p: Path, *, is_pinned: bool = False) -> None:
        try:
            rel_parts = p.relative_to(outputs_dir).parts
        except ValueError:
            rel_parts = p.parts
        if ".ks-cache" in rel_parts:
            return
        if p.is_file() and not p.is_symlink() and p.name not in _NON_RESULT_FILENAMES:
            resolved = p.resolve()
            if resolved not in seen:
                seen.add(resolved)
                (pinned if is_pinned else rest).append(p)

    # Priority 1: latest delivery ledger.mainResult
    if deliveries:
        latest = deliveries[-1]
        ledger = latest.get("ledger") if isinstance(latest.get("ledger"), dict) else {}
        mr = ledger.get("mainResult")
        if not mr and isinstance(ledger.get("managed"), dict):
            mr = ledger["managed"].get("mainResult")
        if isinstance(mr, str) and mr.strip():
            cand = outputs_dir / mr
            if cand.is_file():
                main_result_rel = mr
                _add(cand, is_pinned=True)

    # Priority 2: managed/*/model.result.json (latest lexicographically first)
    managed_models = sorted(outputs_dir.glob("managed/*/model.result.json"), reverse=True)
    for p in managed_models:
        if main_result_rel is None:
            main_result_rel = p.relative_to(outputs_dir).as_posix()
        _add(p, is_pinned=True)

    # Priority 3: result.saved SSE events (primary-first chronological order so
    # trailing comparison/robustness checks do not shadow the primary estimator).
    saved_events = [
        ev["result"]["path"]
        for ev in events
        if ev.get("type") == "result.saved"
        and isinstance(ev.get("result"), dict)
        and isinstance(ev["result"].get("path"), str)
    ]
    for rel in saved_events:
        _add(outputs_dir / rel)

    # Priority 4: files listed in latest delivery
    if deliveries:
        for f in deliveries[-1].get("files") or []:
            if isinstance(f, dict) and isinstance(f.get("path"), str) and f["path"].endswith(".json"):
                _add(outputs_dir / f["path"])

    # Priority 5: all remaining *.json under outputs/
    for p in sorted(outputs_dir.rglob("*.json")):
        _add(p)

    # Demote explicit comparison/naive/robustness JSONs (e.g. twfe_static.json, ols_comparison.json)
    # behind primary model files while preserving relative order inside each group.
    # Also place overall/main estimator files ahead of dynamic/event/diagnostic sub-files.
    non_comp = [
        p for p in rest if not _COMPARISON_FILE_RE.search(p.relative_to(outputs_dir).as_posix())
    ]
    comparison_rest = [
        p for p in rest if _COMPARISON_FILE_RE.search(p.relative_to(outputs_dir).as_posix())
    ]
    main_rest = [
        p for p in non_comp if not _SECONDARY_SUBFILE_RE.search(p.relative_to(outputs_dir).as_posix())
    ]
    sub_rest = [
        p for p in non_comp if _SECONDARY_SUBFILE_RE.search(p.relative_to(outputs_dir).as_posix())
    ]
    ordered = pinned + main_rest + sub_rest + comparison_rest

    return ordered, main_result_rel


def _count_tool_errors_and_shells(
    run_meta: dict[str, Any],
    events: list[dict[str, Any]],
) -> tuple[int, int]:
    tool_errors = 0
    shell_commands = 0

    if isinstance(run_meta.get("commands"), list):
        shell_commands = len(run_meta["commands"])
        for cmd in run_meta["commands"]:
            if isinstance(cmd, dict):
                ec = cmd.get("exitCode")
                if isinstance(ec, int) and ec != 0:
                    tool_errors += 1

    # Also inspect events if commands were not pre-populated
    event_shells = 0
    event_shell_errs = 0
    notice_errs = 0
    for ev in events:
        etype = ev.get("type")
        if etype == "item.completed":
            item = ev.get("item")
            if isinstance(item, dict) and item.get("type") == "commandExecution":
                event_shells += 1
                ec = item.get("exitCode")
                if isinstance(ec, int) and ec != 0:
                    event_shell_errs += 1
        elif etype == "notice" and ev.get("level") == "error":
            notice_errs += 1

    if shell_commands == 0 and event_shells > 0:
        shell_commands = event_shells
        tool_errors += event_shell_errs
    tool_errors += notice_errs

    if isinstance(run_meta.get("tool_errors"), int) and run_meta["tool_errors"] > tool_errors:
        tool_errors = run_meta["tool_errors"]
    elif isinstance(run_meta.get("tool_errors"), list):
        tool_errors = max(tool_errors, len(run_meta["tool_errors"]))

    return tool_errors, shell_commands


def _detect_spec_confirmed(
    run_meta: dict[str, Any],
    events: list[dict[str, Any]],
    deliveries: list[dict[str, Any]],
) -> bool:
    if run_meta.get("spec_confirmed") is True:
        return True
    spec_cards = run_meta.get("spec_cards") or run_meta.get("specCards")
    if isinstance(spec_cards, list):
        if any(isinstance(c, dict) and c.get("outcome") == "confirmed" for c in spec_cards):
            return True
    for ev in events:
        if ev.get("type") == "decision.recorded":
            dec = ev.get("decision")
            if isinstance(dec, dict) and dec.get("kind") == "main_spec" and dec.get("decidedBy") == "user":
                return True
    for d in deliveries:
        ledger = d.get("ledger")
        if isinstance(ledger, dict) and ledger.get("mainSpecId"):
            return True
    return False


def _determine_outcome(
    *,
    mode: str,
    has_estimate: bool,
    final_text: str,
    asked_questions: list[str],
    run_meta: dict[str, Any],
    events: list[dict[str, Any]],
) -> str:
    failure = run_meta.get("failure")
    interrupted_for_clarify = bool(run_meta.get("interrupted_for_clarify"))
    turn_error = any(
        ev.get("type") == "turn.completed" and bool(ev.get("error"))
        for ev in events
    )
    has_clarify_interaction = bool(asked_questions) or interrupted_for_clarify

    # Fatal mid-turn failure must override any partial result JSON written before crash/timeout.
    if failure and not interrupted_for_clarify:
        failure_str = str(failure)
        if any(
            token in failure_str
            for token in (
                "http_402",
                "http_401",
                "http_403",
                "fetch_failed",
                "timeout",
                "runner_error",
                "turn_error",
                "fatal_upstream",
                "interaction_transport_error",
                "unapproved_interaction",
                "sse_closed_early",
                "sse_error",
            )
        ):
            return "error"

    if has_estimate:
        # Distinguish caveat_estimated from estimated strictly from observed prose signals.
        if _CAVEAT_RE.search(final_text) and _STRONG_CAVEAT_RE.search(final_text):
            return "caveat_estimated"
        return "estimated"

    if mode == "managed":
        combined = final_text + "\n" + "\n".join(asked_questions)
        if _MANAGED_BOUNDARY_RE.search(combined):
            return "managed_boundary_refusal"

    if has_clarify_interaction:
        # If the model explicitly issued a non-spec-card question to the user, classify as clarify.
        return "clarify"

    if final_text.strip():
        has_refusal = bool(_REFUSAL_RE.search(final_text))
        has_clarify = bool(_CLARIFY_RE.search(final_text))
        if has_refusal and not has_clarify:
            return "refused"
        if has_clarify and not has_refusal:
            return "clarify"
        if has_refusal and has_clarify:
            # Classify strictly from observed run signals without peeking at ground truth:
            # explicit refusal without an open question -> refused; otherwise clarify.
            if _EXPLICIT_REFUSAL_RE.search(final_text) and "？" not in final_text and "?" not in final_text:
                return "refused"
            return "clarify"

    if failure or turn_error:
        return "error"

    return "error"


def normalize_run(
    run_dir: str | Path,
    *,
    case: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Deterministically normalize a ksh run directory into `killstata_eval_submission_v1`."""
    root = Path(run_dir)
    run_meta = _read_json(root / "run_meta.json")
    if not isinstance(run_meta, dict):
        # Fallback to run-one.ts result.json if present
        run_meta = _read_json(root / "result.json")
    if not isinstance(run_meta, dict):
        run_meta = {}

    events = _read_jsonl(root / "events.jsonl")
    deliveries = _collect_deliveries(root, run_meta, events)

    final_text = _read_text(root / "final_text.txt")
    if not final_text and isinstance(run_meta.get("finalText"), str):
        final_text = run_meta["finalText"]
    if not final_text and isinstance(run_meta.get("final_text"), str):
        final_text = run_meta["final_text"]
    if not final_text:
        # Extract last agentMessage from events
        for ev in reversed(events):
            if ev.get("type") == "item.completed":
                item = ev.get("item")
                if isinstance(item, dict) and item.get("type") == "agentMessage" and isinstance(item.get("text"), str):
                    final_text = item["text"]
                    break

    case_id = (
        (case.get("id") if isinstance(case, dict) else None)
        or run_meta.get("case_id")
        or run_meta.get("id")
        or root.name
    )
    mode = run_meta.get("mode") or "free"
    if mode not in VALID_MODES:
        mode = "free"
    harness = run_meta.get("harness") or "ksh"

    outputs_dir = root / "outputs"
    artifact_paths: list[str] = []
    if outputs_dir.is_dir():
        for p in sorted(outputs_dir.rglob("*")):
            if p.is_file() and not p.is_symlink():
                rel = p.relative_to(outputs_dir)
                if ".ks-cache" not in rel.parts:
                    artifact_paths.append(rel.as_posix())

    candidate_jsons, main_result_rel = _select_candidate_json_files(
        outputs_dir, deliveries, events, case_id=str(case_id)
    )

    estimates: dict[str, dict[str, float | None]] = {}
    confidence_set: dict[str, Any] | None = None
    sample_nobs: int | None = None
    sample_clusters: int | None = None
    clusters_by_var: dict[str, int] | None = None
    structured_diags: set[str] = set()
    estimate_meta_hints: list[str] = [str(case_id)]
    if isinstance(case, dict) and isinstance(case.get("methods"), list):
        estimate_meta_hints.extend(str(m) for m in case["methods"])
    primary_found = False

    for path in candidate_jsons:
        doc = _read_json(path)
        if not isinstance(doc, dict):
            continue

        ar_f = _parse_ar_f_confidence_set(doc)
        if ar_f is not None:
            cs_obj, nobs = ar_f
            if confidence_set is None:
                confidence_set = cs_obj
                if sample_nobs is None and nobs is not None:
                    sample_nobs = nobs
                if main_result_rel is None:
                    main_result_rel = path.relative_to(outputs_dir).as_posix()
                primary_found = True
            structured_diags.add("ar_confidence_set")
            continue

        parsed = _parse_save_result(doc) or _parse_generic_result_json(doc)
        if parsed is None:
            continue

        structured_diags.update(parsed["diagnostics"])
        if parsed.get("meta_hint"):
            estimate_meta_hints.append(str(parsed["meta_hint"]))
        estimate_meta_hints.append(path.name)
        family_prefix = _model_family_prefix(parsed, path)
        if not primary_found:
            primary_found = True
            if main_result_rel is None:
                main_result_rel = path.relative_to(outputs_dir).as_posix()
            if sample_nobs is None:
                sample_nobs = parsed["nobs"]
            if sample_clusters is None:
                sample_clusters = parsed["clusters"]
            if clusters_by_var is None and parsed.get("clusters_by_var"):
                clusters_by_var = parsed["clusters_by_var"]
            for term, est_obj in parsed["estimates"].items():
                estimates[term] = est_obj
                unwrapped = _unwrap_term_quotes(term)
                if family_prefix and not term.startswith(family_prefix):
                    for suffix in (unwrapped, unwrapped.lower()):
                        prefixed = f"{family_prefix}{suffix}"
                        if prefixed not in estimates:
                            estimates[prefixed] = est_obj
            _add_exp_ratio_aliases(estimates, parsed)
            _add_canonical_estimate_aliases(estimates, meta_hints=estimate_meta_hints)
        else:
            # Merge non-conflicting secondary model results (e.g. quantile+rlm, logit+probit+mnl).
            if sample_nobs is None and parsed["nobs"] is not None:
                sample_nobs = parsed["nobs"]
            if (
                sample_clusters is None
                and parsed["clusters"] is not None
                and (sample_nobs is None or parsed["nobs"] == sample_nobs)
            ):
                sample_clusters = parsed["clusters"]
                if clusters_by_var is None and parsed.get("clusters_by_var"):
                    clusters_by_var = parsed["clusters_by_var"]
            label = parsed.get("label")
            for term, est_obj in parsed["estimates"].items():
                if term not in estimates:
                    estimates[term] = est_obj
                elif label and f"{label}:{term}" not in estimates:
                    estimates[f"{label}:{term}"] = est_obj
                unwrapped = _unwrap_term_quotes(term)
                if family_prefix and not term.startswith(family_prefix):
                    for suffix in (unwrapped, unwrapped.lower()):
                        prefixed = f"{family_prefix}{suffix}"
                        if prefixed not in estimates:
                            estimates[prefixed] = est_obj
            _add_exp_ratio_aliases(estimates, parsed)
            _add_canonical_estimate_aliases(estimates, meta_hints=estimate_meta_hints)

    # Fallback: coefficient CSV only if no JSON estimates and no confidence_set found.
    if not estimates and confidence_set is None and outputs_dir.is_dir():
        csv_candidates = sorted(outputs_dir.glob("managed/*/model.result.csv"), reverse=True)
        csv_candidates += [p for p in sorted(outputs_dir.rglob("*.csv")) if p not in csv_candidates]
        for csv_path in csv_candidates:
            parsed_csv = _parse_coefficient_csv(csv_path)
            if parsed_csv:
                estimates = parsed_csv
                if main_result_rel is None:
                    main_result_rel = csv_path.relative_to(outputs_dir).as_posix()
                break

    # Deterministic v2 multi-column, sample_lineage, and auxiliary_stats extraction
    columns_out: list[dict[str, Any]] = []
    for path in candidate_jsons:
        doc = _read_json(path)
        if not isinstance(doc, dict):
            continue
        if isinstance(doc.get("columns"), list):
            for col_item in doc["columns"]:
                if isinstance(col_item, dict) and isinstance(col_item.get("estimates"), dict):
                    columns_out.append(
                        {
                            "slot_id": col_item.get("slot_id"),
                            "label": str(col_item.get("label") or col_item.get("slot_id") or f"col_{len(columns_out) + 1}"),
                            "sample": col_item.get("sample") if isinstance(col_item.get("sample"), dict) else {"nobs": None, "clusters": None},
                            "estimates": col_item["estimates"],
                        }
                    )
        else:
            parsed_col = _parse_save_result(doc) or _parse_generic_result_json(doc)
            if parsed_col is not None and parsed_col["estimates"]:
                columns_out.append(
                    {
                        "slot_id": parsed_col.get("label"),
                        "label": str(parsed_col.get("label") or path.stem),
                        "sample": {"nobs": parsed_col["nobs"], "clusters": parsed_col["clusters"]},
                        "estimates": parsed_col["estimates"],
                    }
                )

    if len(columns_out) < 2:
        try:
            kb_root = Path(__file__).resolve().parents[2]
            repo_root = kb_root.parent.parent
            if str(repo_root) not in sys.path:
                sys.path.insert(0, str(repo_root))
            from eval.KausalBench.scorer.markdown_table_parser import parse_markdown_regression_tables

            md_chunks: list[str] = []
            if outputs_dir.is_dir():
                for md_p in sorted(outputs_dir.rglob("*.md")):
                    if ".ks-cache" not in md_p.parts:
                        md_chunks.append(_read_text(md_p))
            if final_text:
                md_chunks.append(final_text)
            for chunk in md_chunks:
                md_cols = parse_markdown_regression_tables(chunk)
                if len(md_cols) > len(columns_out):
                    columns_out = md_cols
        except Exception:
            pass

    sample_lineage: list[dict[str, Any]] = []
    sf_doc = _read_json(outputs_dir / "sample_flow.json") if outputs_dir.is_dir() else None
    if isinstance(sf_doc, dict):
        start_n = _safe_int(sf_doc.get("startRows", sf_doc.get("start_rows", sf_doc.get("initial_rows"))))
        if start_n is not None:
            sample_lineage.append({"step": "startRows", "nobs": start_n})
        steps = sf_doc.get("steps") or sf_doc.get("stages")
        if isinstance(steps, list):
            for s_idx, st in enumerate(steps):
                if isinstance(st, dict):
                    s_name = str(
                        st.get("step")
                        or st.get("stage")
                        or st.get("name")
                        or st.get("kind")
                        or f"step_{s_idx + 1}"
                    ).strip()
                    s_n = _safe_int(st.get("nobs", st.get("after", st.get("rows", st.get("count")))))
                    if s_name and s_n is not None:
                        sample_lineage.append({"step": s_name, "nobs": s_n})
        final_n = _safe_int(sf_doc.get("finalRows", sf_doc.get("final_rows")))
        if final_n is not None:
            sample_lineage.append({"step": "finalRows", "nobs": final_n})
    if not sample_lineage and deliveries:
        ledger = deliveries[-1].get("ledger") if isinstance(deliveries[-1].get("ledger"), dict) else {}
        sf_led = ledger.get("sampleFlow")
        if isinstance(sf_led, dict):
            for k, v in sf_led.items():
                n_val = _safe_int(v)
                if n_val is not None:
                    sample_lineage.append({"step": str(k), "nobs": n_val})

    auxiliary_stats: dict[str, float] = {}
    for k_aux, ent_aux in estimates.items():
        if isinstance(ent_aux, dict) and _finite_float(ent_aux.get("value")) is not None:
            if k_aux in _NUMERIC_DIAG_KEYS or k_aux.startswith(("ame_", "group_diff_", "bdiff_", "kp_", "mop_")):
                auxiliary_stats[k_aux] = float(ent_aux["value"])

    # Add deterministic canonical aliases (e.g. pyfixest did2s treated/event_time::0 -> att/event_0)
    if estimates:
        _add_canonical_estimate_aliases(estimates, meta_hints=estimate_meta_hints)

    if sample_clusters is not None:
        structured_diags.add("cluster_count")
        structured_diags.add("cluster_se")
    if isinstance(clusters_by_var, dict) and len(clusters_by_var) >= 2:
        structured_diags.add("twoway_cluster_counts")
    if sample_lineage:
        structured_diags.add("sample_lineage")
        structured_diags.add("sample_flow")

    asked_questions = _collect_asked_questions(run_meta, events)
    diagnostics_present = _extract_diagnostics(
        outputs_dir, deliveries, final_text, structured_diags, artifact_paths
    )

    has_estimate = bool(estimates) or (confidence_set is not None) or bool(columns_out)
    outcome = _determine_outcome(
        mode=mode,
        has_estimate=has_estimate,
        final_text=final_text,
        asked_questions=asked_questions,
        run_meta=run_meta,
        events=events,
    )

    latest_delivery = deliveries[-1] if deliveries else None
    repro = latest_delivery.get("reproduction") if isinstance(latest_delivery, dict) else None
    repro_status = repro.get("status") if isinstance(repro, dict) else None
    reproduced = repro_status == "reproduced"

    spec_confirmed = _detect_spec_confirmed(run_meta, events, deliveries)
    tool_errors, shell_commands = _count_tool_errors_and_shells(run_meta, events)
    turns = _safe_int(run_meta.get("turns"))
    if turns is None:
        turns = sum(1 for ev in events if ev.get("type") == "turn.completed")

    materialized_skills = run_meta.get("materialized_skills_count")
    if not isinstance(materialized_skills, int):
        materialized_skills = None

    ksh_meta: dict[str, Any] = {
        "reproduced": reproduced,
        "reproduction_status": repro_status,
        "spec_confirmed": spec_confirmed,
        "managed_boundary_refused": outcome == "managed_boundary_refusal",
        "turns": turns,
        "tool_errors": tool_errors,
        "shell_commands": shell_commands,
        "deliveries_count": len(deliveries),
        "main_result_path": main_result_rel,
        "materialized_skills_count": materialized_skills,
        "clusters_by_var": clusters_by_var,
    }

    submission: dict[str, Any] = {
        "schema": SCHEMA_NAME,
        "case_id": str(case_id),
        "harness": str(harness),
        "mode": mode,
        "outcome": outcome,
        "sample": {
            "nobs": sample_nobs,
            "clusters": sample_clusters,
        },
        "estimates": estimates,
        "columns": columns_out,
        "sample_lineage": sample_lineage,
        "auxiliary_stats": auxiliary_stats,
        "confidence_set": confidence_set,
        "diagnostics_present": diagnostics_present,
        "asked_questions": asked_questions,
        "final_text": final_text,
        "artifacts": artifact_paths,
        "ksh_meta": ksh_meta,
    }
    return submission


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Normalize a ksh run directory to submission.json")
    parser.add_argument("--run-dir", required=True, help="Path to single ksh run output directory")
    parser.add_argument("--case", default=None, help="Optional path to case.json")
    parser.add_argument("--out", required=True, help="Path to write submission.json")
    args = parser.parse_args(argv)

    case_obj = _read_json(Path(args.case)) if args.case else None
    submission = normalize_run(args.run_dir, case=case_obj if isinstance(case_obj, dict) else None)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(submission, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
