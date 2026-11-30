"""一次保存模型结果：系数、协方差、自由度、样本掩码、聚类数与库版本。

支持 pyfixest、linearmodels（面板与 IV）、statsmodels。输出不含时间戳，使同一程序重跑得到逐字节相同的文件，
这样复现检查才有意义。取不到的信息写 null 并说明原因，不猜测。"""

from __future__ import annotations

import csv
import importlib.metadata as md
import json
import math
import os
import sys
from pathlib import Path
from typing import Any

from .errors import EngineError
from .result_schema import DEFAULT_MAX_BYTES, _key, validate_result_record

__all__ = ["save_result", "load_result"]
SCHEMA_VERSION = 2


def _num(v: Any):
    """转为 JSON 可序列化的数；NaN/inf 记为 None。"""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _list(a: Any) -> list:
    import numpy as np
    return [_num(v) for v in np.asarray(a, dtype=float).ravel()]


def _matrix(m: Any) -> list[list]:
    import numpy as np
    arr = np.asarray(m, dtype=float)
    return [[_num(v) for v in row] for row in arr]


def _label(v: Any):
    import numpy as np
    if isinstance(v, tuple):
        return [_label(x) for x in v]
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.floating,)):
        return float(v)
    if isinstance(v, (str, int, float, bool)) or v is None:
        return v
    return str(v)


def _version(pkg: str) -> str | None:
    try:
        return md.version(pkg)
    except md.PackageNotFoundError:
        return None


def _mask(data: Any, used: Any) -> tuple[list[bool] | None, str | None]:
    """data 的每一行是否进入估计样本；索引对不上时返回 None 与原因。"""
    if data is None:
        return None, "未提供 data，只保存了进入样本的行标识（sample_index）"
    try:
        import pandas as pd
        idx = pd.Index(list(used)) if not isinstance(used, pd.Index) else used
        if isinstance(idx, pd.MultiIndex) or isinstance(data.index, pd.MultiIndex):
            flags = data.index.isin(idx)
        else:
            flags = data.index.isin(idx)
        flags = [bool(x) for x in flags]
        if sum(flags) != len(idx):
            return None, f"data 的索引与估计样本不匹配（匹配 {sum(flags)} 行，样本 {len(idx)} 行）；请传入估计时使用的同一份 data"
        return flags, None
    except Exception as e:  # noqa: BLE001 - 掩码是辅助信息，失败时说明原因即可
        return None, f"无法计算样本掩码：{type(e).__name__}"


def _n_unique(x: Any) -> int | None:
    try:
        import numpy as np
        import pandas as pd
        return int(pd.Series(np.asarray(x).ravel()).dropna().nunique())
    except Exception:  # noqa: BLE001
        return None


def _metadata_value(value: Any, _depth: int = 0):
    """只保留白名单字段里的有限标量/短数组，不dump任意对象。"""
    import numpy as np
    if isinstance(value, np.generic):
        value = value.item()
    if value is None or type(value) is bool:
        return value
    if type(value) in (int, float):
        return value if _num(value) is not None else None
    if isinstance(value, str):
        try:
            return value if len(value.encode("utf-8")) <= 128 else None
        except UnicodeEncodeError:
            return None
    if isinstance(value, np.ndarray):
        if value.ndim > 2 or value.size > 16:
            return None
        return _metadata_value(value.tolist(), _depth)
    if isinstance(value, (list, tuple)) and len(value) <= 16:
        if _depth >= 2:
            return None
        result = [_metadata_value(v, _depth + 1) for v in value]
        return None if any(item is None and original is not None for original, item in zip(value, result)) else result
    return None


def _positive_df(value: Any):
    import numpy as np
    if isinstance(value, (bool, np.bool_)) or not isinstance(value, (int, float, np.integer, np.floating)):
        return None
    number = _num(value)
    return number if number is not None and number > 0 else None


def _safe_count(value: Any):
    number = _metadata_value(value)
    if type(number) not in (int, float) or not 0 <= number <= 2**53 - 1:
        return None
    return int(number) if float(number).is_integer() else None


def _inference_metadata(model: Any, rec: dict) -> dict:
    inference = {"distribution": "unknown", "df": None, "ci_level": None,
                 "small_sample": None, "library_config": None}
    library = rec["library"]
    if rec["library_version"] != {"pyfixest": "0.60.0", "linearmodels": "7.0", "statsmodels": "0.15.0"}.get(library):
        return inference
    flag = None; df = None
    if library == "pyfixest":
        from pyfixest.estimation.models.feols_ import Feols
        if type(model) is not Feols or getattr(model, "_method", None) != "feols" or getattr(model, "_is_iv", None) is not False:
            return inference
        flag = True; df = _positive_df(getattr(model, "_df_t", None))
        ssc = getattr(model, "_ssc_dict", None)
        inference["library_config"] = {"method": "feols", "is_iv": False,
            "has_weights": bool(getattr(model, "_has_weights", False)),
            "vcov_type": _metadata_value(getattr(model, "_vcov_type", None)),
            "vcov_detail": _metadata_value(getattr(model, "_vcov_type_detail", None)),
            "ssc": {k: _metadata_value(ssc.get(k)) if isinstance(ssc, dict) else None
                    for k in ("k_adj", "k_fixef", "G_adj", "G_df")}}
        inference["small_sample"] = {k: _metadata_value(getattr(model, attr, None))
                                     for k, attr in (("ssc", "_ssc"), ("df_k", "_df_k"), ("effective_G", "_G"))}
    elif library == "linearmodels":
        from linearmodels.panel.model import PanelOLS
        from linearmodels.panel.results import PanelEffectsResults
        if type(model) is not PanelEffectsResults or type(model.model) is not PanelOLS:
            return inference
        flag = _metadata_value(getattr(model, "_debiased", None))
        df = _positive_df(getattr(model, "df_resid", None))
        cov = getattr(getattr(model, "_deferred_cov", None), "__self__", None)
        inference["library_config"] = {"cov_type": _metadata_value(getattr(model, "_cov_type", None))}
        inference["small_sample"] = {"debiased": flag, **{k: _metadata_value(getattr(cov, attr, None))
            for k, attr in (("extra_df", "_extra_df"), ("scale", "_scale"), ("group_debias", "_group_debias"))}}
    elif library == "statsmodels":
        from statsmodels.regression.linear_model import OLS, OLSResults
        raw = getattr(model, "_results", model)
        if type(raw) is not OLSResults or type(raw.model) is not OLS:
            return inference
        flag = _metadata_value(getattr(raw, "use_t", None))
        df = _positive_df(getattr(raw, "df_resid_inference", raw.df_resid))
        config = getattr(raw, "cov_kwds", None)
        inference["library_config"] = {"cov_type": _metadata_value(getattr(raw, "cov_type", None)), "use_t": flag}
        inference["small_sample"] = {k: _metadata_value(config.get(k)) if isinstance(config, dict) else None
                                     for k in ("use_correction", "adjust_df")}
    if type(flag) is bool and (flag is False or df is not None):
        inference.update(distribution="t" if flag else "normal", df=df if flag else None, ci_level=.95)
    return inference


def _add_v2_fields(model: Any, rec: dict) -> None:
    rec["identity"] = {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None}
    reason = "未建立受管行身份，旧索引/掩码不能认证源行。"
    count = rec["nobs"]
    if rec["library"] == "pyfixest" and getattr(model, "_weights_type", None) == "fweights":
        rows = _safe_count(getattr(model, "_N_rows", None))
        if rows != count:
            reason = f"频数权重nobs={count}与物理行数{rows if rows is not None else '未知'}不同，未建立行身份。"
            count = None
    rec["analysis_sample"] = {"count": count, "identity_columns": [], "ordered_hash": None, "set_hash": None,
                              "source_refs": [], "derivation_refs": [], "alignment": "unknown", "reason": reason}
    binding = None
    if rec["library"] in ("statsmodels", "linearmodels"):
        from .research_fit import _lookup_model_sample
        binding = _lookup_model_sample(model)
        if binding is not None and binding["used"]["physical_count"] == count:
            source_refs = list(dict.fromkeys(item["source_ref"] for item in binding["components"]))
            position_evidence = "真实缺失及singleton剔除位置" if rec["library"] == "linearmodels" else "真实缺失位置"
            reason = f"拟合时声明ID经本次库{position_evidence}映射，尚未独立核对已确认预期主样本或来源。"
            rec["analysis_sample"].update(identity_columns=[item["column"] for item in binding["components"]],
                ordered_hash=binding["used"]["ordered_hash"], set_hash=binding["used"]["set_hash"],
                source_refs=source_refs, reason=reason)
            rec["identity"]["inputs"] = [{"source_ref": ref, "content_sha256": None, "read_sha256": None}
                                          for ref in source_refs]
        else:
            binding = None
    rec["inference"] = _inference_metadata(model, rec)
    evidence = {"": {"source": "unknown", "reason": "独立结果声明，未绑定受管执行；不认证对象未改或研究结论。"}}
    def declare(path, source, reason=None):
        evidence[path] = {"source": source, "reason": reason}
    for name in ("library", "library_version", "model_class", "spec", "dependent", "coefficients", "vcov",
                 "nobs", "df", "r2", "r2_within", "environment"):
        declare(_key("", name), "library_extracted")
    declare("/identity", "unknown", "仅拟合时声明的输入引用，未独立核对来源；未绑定受管执行、规格或代码。" if binding is not None
            else "未提供受管执行、规格、输入或代码绑定，忽略模型自填身份属性。")
    declare("/analysis_sample", "unknown", reason)
    if binding is not None:
        declared_reason = f"身份列/来源引用由调用方声明；行位置取自本次库{position_evidence}，不认证来源或预期样本。"
        for name in ("identity_columns", "source_refs", "ordered_hash", "set_hash"):
            path = _key("/analysis_sample", name)
            declare(path, "caller_declared", declared_reason)
            if isinstance(rec["analysis_sample"][name], list):
                for i in range(len(rec["analysis_sample"][name])):
                    declare(_key(path, i), "caller_declared", declared_reason)
        for i in range(len(rec["identity"]["inputs"])):
            declare(_key(_key("/identity/inputs", i), "source_ref"), "caller_declared", declared_reason)
    declare("/analysis_sample/count", "library_extracted" if count is not None else "unknown", None if count is not None else reason)
    declare("/label", "caller_declared", "调用方提供的展示标签，不授予来源认证。")
    declare("/sample", "unknown", "仅旧库标签与调用方data索引比较，不能证明源行对应。")
    for name in ("nobs", "used_rows", "index"):
        declare(_key("/sample", name), "library_extracted", "库内旧行标签/计数，不认证源行。")
    declare("/sample/mask", "caller_declared", "仅依据调用方data索引计算，不能证明同索引内容相同。")
    if rec["library"] == "statsmodels":
        declare("/fixed_effects", "unknown", "OLS对象不保存研究FE角色，不从公式或哑变量标签猜测。")
        if getattr(model.params, "ndim", 1) == 2:
            k_exog, n_eq = model.params.shape
            _, anonymous = _statsmodels_2d_labels(model, k_exog, n_eq)
        else:
            labels = getattr(model.params, "index", None)
            if labels is None:
                labels = getattr(model.model, "exog_names", None)
            anonymous = labels is None or len(labels) != len(model.params)
        if anonymous:
            for path in ("/coefficients/names", "/vcov/names"):
                declare(path, "unknown", "库未保留可对齐的原标签，当前名称是匿名占位。")
    else:
        declare("/fixed_effects", "library_extracted", "当前对象保存的标签，可能含库生成名，不认证原始输入列。")
        if rec["library"] == "linearmodels":
            labels = list(getattr(getattr(model.model.dependent, "index", None), "names", []))
            other = getattr(getattr(model.model, "_other_effect_cats", None), "dataframe", None)
            labels += list(other.columns) if other is not None else []
            for i, name in enumerate(rec["fixed_effects"]):
                if name not in labels:
                    declare(_key("/fixed_effects", i), "unknown", "原FE标签未保留，当前是匿名角色占位。")
    clusters = rec["clusters"]
    if clusters["note"] == "非聚类标准误":
        declare("/clusters", "library_extracted", "当前库协方差不是聚类类型。")
    else:
        declare("/clusters", "unknown", clusters["note"] or "聚类原名/分组来源仍需独立核对。")
        raw_cv = getattr(model, "_clustervar", None) if rec["library"] == "pyfixest" else None
        has_named_vars = rec["library"] == "pyfixest" and bool(
            ([raw_cv.strip()] if raw_cv.strip() else []) if isinstance(raw_cv, str) else list(raw_cv or [])
        )
        declare("/clusters/variables", "library_extracted" if has_named_vars else "unknown",
                None if has_named_vars else "未认证原聚类变量名，当前名称仅为匿名维度。")
        for name, value in clusters["counts"].items():
            declare(_key("/clusters/counts", name), "library_extracted" if value is not None else "unknown",
                    None if value is not None else "实际分组信息不足，不能借caller参数补组数。")
    inference = rec["inference"]
    declare("/inference", "unknown", "该类/方法/版本或推断配置未在当前OLS/FE白名单内，不能猜测。")
    for name in ("small_sample", "library_config"):
        if inference[name] is not None:
            declare(_key("/inference", name), "library_extracted")
    if inference["distribution"] != "unknown":
        for name in ("distribution", "df", "ci_level"):
            declare(_key("/inference", name), "library_extracted", "已核库默认无参CI为95%。" if name == "ci_level" else None)
    def unknown_nulls(value, path=""):
        if value is None:
            declare(path, "unknown", "当前对象未保留该值，或值非有限；不补造。")
        elif isinstance(value, dict):
            for name, item in value.items():
                unknown_nulls(item, _key(path, name))
        elif isinstance(value, list):
            for i, item in enumerate(value):
                unknown_nulls(item, _key(path, i))
    unknown_nulls(rec)
    if inference["distribution"] == "normal":
        declare("/inference/df", "library_extracted", "normal推断不使用t自由度，null为已知不适用。")
    if "panel" in rec:
        declare("/panel/entities", "library_extracted" if rec["panel"]["entities"] is not None else "unknown",
                None if rec["panel"]["entities"] is not None else "库内entity计数不是非负安全整数，不能取整猜测。")
    rec["evidence"] = evidence


def _from_pyfixest(m: Any, data: Any, cluster: Any) -> dict:
    import pandas as pd
    names = [str(n) for n in m._coefnames]
    ci = m.confint()
    rec = {
        "library": "pyfixest", "library_version": _version("pyfixest"), "model_class": type(m).__name__,
        "spec": getattr(m, "_fml", None), "dependent": getattr(m, "_depvar", None),
        "coefficients": {"names": names, "estimate": _list(m._beta_hat), "std_error": _list(m._se), "t": _list(m._tstat), "p": _list(m._pvalue),
                         "ci_low": _list(ci.iloc[:, 0]), "ci_high": _list(ci.iloc[:, 1])},
        "vcov": {"names": names, "matrix": _matrix(m._vcov), "type": str(getattr(m, "_vcov_type", None)), "detail": str(getattr(m, "_vcov_type_detail", None))},
        "nobs": int(m._N), "df": {"t_dist": _num(getattr(m, "_df_t", None)), "k": int(getattr(m, "_k", len(names)))},
        "fixed_effects": [t.strip() for t in str(getattr(m, "_fixef", "") or "").split("+") if t.strip()],
        "r2": _num(getattr(m, "_r2", None)), "r2_within": _num(getattr(m, "_r2_within", None)),
    }
    raw_cv = getattr(m, "_clustervar", None)
    cv = ([raw_cv.strip()] if raw_cv.strip() else []) if isinstance(raw_cv, str) else list(raw_cv or [])
    vcov_label = f"{getattr(m, '_vcov_type', '')} {getattr(m, '_vcov_type_detail', '')}".lower()
    is_clustered = bool(getattr(m, "_is_clustered", False)) or bool(cv) or ("crv" in vcov_label) or ("cluster" in vcov_label)
    if is_clustered:
        if cv:
            cluster_df = getattr(m, "_cluster_df", None)
            n_rows = getattr(m, "_N_rows", None)
            actual = isinstance(cluster_df, pd.DataFrame) and len(cluster_df) == n_rows
            if not actual and getattr(m, "_method", None) == "did2s":
                fit_df = getattr(m, "_data", None)
                if isinstance(fit_df, pd.DataFrame) and len(fit_df) == n_rows:
                    cluster_df = fit_df
                    actual = True
            # _G可能是SSC的min有效组数；只从实际拟合样本的分组计算各维count。
            counts = {str(c): (_n_unique(cluster_df[c]) or None) if actual and c in cluster_df.columns else None for c in cv}
            note = None if counts and all(n is not None for n in counts.values()) else "实际聚类分组信息未保留，部分组数未知。"
            rec["clusters"] = {"variables": [str(c) for c in cv], "counts": counts, "note": note}
        else:
            # 例如 pyfixest.did2s：_vcov_type='CRV1' 但库未保留 _clustervar/_cluster_df；
            # 仅对 did2s 读取库在 _did2s_vcov 计算的标量整数 _G（实际非空聚类数），不用 feols 的 SSC 列表 _G。
            g_val = getattr(m, "_G", None)
            g_count = _safe_count(g_val) if getattr(m, "_method", None) == "did2s" and not isinstance(g_val, (list, tuple)) else None
            if g_count is not None and 0 < g_count <= rec["nobs"]:
                rec["clusters"] = {
                    "variables": ["(clusters)"],
                    "counts": {"(clusters)": g_count},
                    "note": "聚类标准误；原聚类变量名未保留，采用匿名维度，组数取自当前库对象实际聚类数。",
                }
            else:
                rec["clusters"] = {
                    "variables": [],
                    "counts": {},
                    "note": "聚类标准误，但结果对象未保留聚类变量与实际分组信息，无法确定聚类数。",
                }
    else:
        rec["clusters"] = {"variables": [], "counts": {}, "note": "非聚类标准误"}
    return rec, m._data.index


def _from_linearmodels(r: Any, data: Any, cluster: Any) -> dict:
    import numpy as np
    cls = type(r).__name__
    names = [str(n) for n in r.params.index]
    ci = r.conf_int()
    rec = {
        "library": "linearmodels", "library_version": _version("linearmodels"), "model_class": cls,
        "spec": getattr(getattr(r.model, "formula", None), "__str__", lambda: None)() if getattr(r.model, "formula", None) else None,
        "dependent": str(getattr(r.model.dependent, "vars", [None])[0]) if hasattr(r.model, "dependent") else None,
        "coefficients": {"names": names, "estimate": _list(r.params.values), "std_error": _list(r.std_errors.values), "t": _list(r.tstats.values), "p": _list(r.pvalues.values),
                         "ci_low": _list(ci.iloc[:, 0]), "ci_high": _list(ci.iloc[:, 1])},
        "vcov": {"names": names, "matrix": _matrix(r.cov.values if hasattr(r.cov, "values") else r.cov), "type": str(r._cov_type), "detail": None},
        "nobs": int(r.nobs), "df": {"resid": _num(r.df_resid), "model": _num(getattr(r, "df_model", None))},
        "fixed_effects": [], "r2": _num(getattr(r, "rsquared", None)), "r2_within": _num(getattr(r, "rsquared_within", None)),
    }
    index_names = list(getattr(getattr(r.model.dependent, "index", None), "names", []))
    for flag, position, anonymous in (("entity_effects", 0, "(entity)"), ("time_effects", 1, "(time)")):
        if getattr(r.model, flag, False):
            name = index_names[position] if len(index_names) > position else None
            rec["fixed_effects"].append(str(name) if name is not None and str(name) else anonymous)
    if getattr(r.model, "other_effects", False):
        other = getattr(getattr(r.model, "_other_effect_cats", None), "dataframe", None)
        columns = list(other.columns) if other is not None else []
        rec["fixed_effects"].extend([str(c) if c is not None and str(c) else f"(other_effect_{i + 1})"
                                     for i, c in enumerate(columns)] or ["(other_effects)"])
    counts = {}; variables: list[str] = []
    if "clustered" in str(r._cov_type).lower():
        note = "结果对象未保留有效的实际聚类分组，无法确定聚类数；caller cluster不作为拟合事实。"
        cfg = getattr(r, "cov_config", None)
        cov = getattr(getattr(r, "_deferred_cov", None), "__self__", None)
        groups = cfg.get("clusters") if isinstance(cfg, dict) else getattr(cov, "_clusters", None)
        try:
            groups = np.asarray(groups) if groups is not None else None
            if (groups is not None and groups.ndim in (1, 2) and groups.shape[0] == r.nobs
                    and (groups.ndim == 1 or groups.shape[1] in (1, 2))):
                groups = groups.reshape(-1, 1) if groups.ndim == 1 else groups
                variables = ["(clusters)"] if groups.shape[1] == 1 else ["(clusters_1)", "(clusters_2)"]
                counts = {name: int(np.unique(groups[:, i]).size) for i, name in enumerate(variables)}
                note = "实际分组来自库对象；原聚类变量名未知，使用匿名维度。"
        except (TypeError, ValueError):
            variables = []; counts = {}
    else:
        note = "非聚类标准误"
    rec["clusters"] = {"variables": variables, "counts": counts, "note": note}
    used = r.model.dependent.index if hasattr(r.model, "dependent") and hasattr(r.model.dependent, "index") else None
    if hasattr(r, "entity_effects") or "Effects" in cls:
        info = getattr(r, "entity_info", None)
        rec["panel"] = {"entities": _safe_count(info["total"]) if info is not None else None}
    return rec, used


def _statsmodels_2d_labels(r: Any, k_exog: int, n_eq: int) -> tuple[list[str], bool]:
    """为二维 statsmodels 参数矩阵（如 MNLogitResults）生成与 cov_params() 同序的 alt:exog 名称。"""
    import numpy as np

    exog_labels = getattr(r.params, "index", None)
    if exog_labels is None or len(exog_labels) != k_exog:
        exog_labels = getattr(r.model, "exog_names", None)
    anonymous = False
    if exog_labels is None or len(exog_labels) != k_exog:
        exog_labels = [f"x{i}" for i in range(k_exog)]
        anonymous = True

    ymap = getattr(r.model, "_ynames_map", None)
    alt_labels: list[str] | None = None
    if isinstance(ymap, dict) and all((i + 1) in ymap for i in range(n_eq)):
        alt_labels = [str(ymap[i + 1]) for i in range(n_eq)]
    if alt_labels is None:
        endog = getattr(r.model, "endog", None)
        if endog is not None:
            uniq = np.unique(endog)
            if len(uniq) == n_eq + 1:
                alt_labels = [str(v) for v in uniq[1:]]
    if alt_labels is None:
        cols = getattr(r.params, "columns", None)
        if cols is not None and len(cols) == n_eq:
            alt_labels = [str(c) for c in cols]
    if alt_labels is None:
        alt_labels = [f"eq{i}" for i in range(n_eq)]
        anonymous = True

    return [f"{alt}:{exog}" for alt in alt_labels for exog in exog_labels], anonymous


def _from_statsmodels(r: Any, data: Any, cluster: Any) -> dict:
    import numpy as np
    params_arr = np.asarray(r.params, dtype=float)
    ci = np.asarray(r.conf_int())
    if params_arr.ndim == 2:
        k_exog, n_eq = params_arr.shape
        names, _ = _statsmodels_2d_labels(r, k_exog, n_eq)
        estimate = _list(params_arr.T)
        std_error = _list(np.asarray(r.bse, dtype=float).T)
        t_vals = _list(np.asarray(r.tvalues, dtype=float).T)
        p_vals = _list(np.asarray(r.pvalues, dtype=float).T)
        if ci.ndim == 3 and ci.shape == (n_eq, k_exog, 2):
            ci = ci.reshape(n_eq * k_exog, 2)
    else:
        labels = getattr(r.params, "index", None)
        if labels is None:
            labels = getattr(r.model, "exog_names", None)
            if labels is None or len(labels) != len(r.params):
                labels = [f"x{i}" for i in range(len(r.params))]
        names = [str(n) for n in labels]
        estimate = _list(r.params)
        std_error = _list(r.bse)
        t_vals = _list(r.tvalues)
        p_vals = _list(r.pvalues)
    cov_type = getattr(r, "cov_type", getattr(r, "cov", "unknown"))
    rec = {
        "library": "statsmodels", "library_version": _version("statsmodels"), "model_class": type(r.model).__name__,
        "spec": getattr(r.model, "formula", None), "dependent": getattr(r.model, "endog_names", None),
        "coefficients": {"names": names, "estimate": estimate, "std_error": std_error, "t": t_vals, "p": p_vals, "ci_low": _list(ci[:, 0]), "ci_high": _list(ci[:, 1])},
        "vcov": {"names": names, "matrix": _matrix(r.cov_params()), "type": str(cov_type), "detail": None},
        "nobs": int(r.nobs), "df": {"resid": _num(r.df_resid), "model": _num(r.df_model)}, "fixed_effects": [],
        "r2": _num(getattr(r, "rsquared", None)), "r2_within": None,
    }
    if str(cov_type).lower().startswith("cluster"):
        rec["clusters"] = {"variables": [], "counts": {}, "note": "实际聚类分组缺失或形状不符，无法确定聚类数；不借caller/data补充。"}
        config = getattr(r, "cov_kwds", None)
        groups = config.get("groups") if isinstance(config, dict) else None
        try:
            groups = np.asarray(groups) if groups is not None else None
            if (groups is not None and groups.ndim in (1, 2) and groups.shape[0] == r.nobs
                    and (groups.ndim == 1 or groups.shape[1] in (1, 2))):
                groups = groups.reshape(-1, 1) if groups.ndim == 1 else groups
                variables = ["(groups)"] if groups.shape[1] == 1 else ["(groups_1)", "(groups_2)"]
                counts = {name: int(np.unique(groups[:, i]).size) for i, name in enumerate(variables)}
                rec["clusters"] = {"variables": variables, "counts": counts,
                                   "note": "未认证原聚类变量名，采用匿名维度；组数来自当前库对象实际分组。"}
        except (TypeError, ValueError):
            pass  # 保留明确的聚类元数据未知状态，不伪装为非聚类。
    else:
        rec["clusters"] = {"variables": [], "counts": {}, "note": "非聚类标准误"}
    return rec, r.model.data.row_labels


def save_result(model: Any, path: str | os.PathLike[str], *, data: Any = None, cluster: Any = None, label: str | None = None, csv_table: bool = True) -> dict[str, Any]:
    """把一个已拟合的模型结果完整保存到 JSON（并可同时保存系数表 CSV），返回保存的记录。

    data：估计时使用的同一份 DataFrame（用于生成旧样本掩码，不认证源行）。
    cluster：保留兼容签名；不再用它填充linearmodels的实际拟合分组事实。"""
    module = type(model).__module__
    if module.startswith("pyfixest"):
        rec, used = _from_pyfixest(model, data, cluster)
    elif module.startswith("linearmodels"):
        rec, used = _from_linearmodels(model, data, cluster)
    elif module.startswith("statsmodels"):
        rec, used = _from_statsmodels(model, data, cluster)
    else:
        raise EngineError("UNSUPPORTED_RESULT", f"不支持的结果对象：{module}.{type(model).__name__}。支持 pyfixest、linearmodels、statsmodels。", field="model")
    flags, why = _mask(data, used) if used is not None else (None, "结果对象没有提供进入样本的行标识")
    n_used = len(used) if used is not None else None
    rec["sample"] = {"nobs": rec["nobs"], "used_rows": n_used, "mask": flags, "mask_note": why,
                     "index": [_label(v) for v in used] if used is not None and flags is None else None}
    rec["schema_version"] = SCHEMA_VERSION; rec["label"] = label
    rec["environment"] = {"python": ".".join(map(str, sys.version_info[:3])), "numpy": _version("numpy"), "pandas": _version("pandas"), "scipy": _version("scipy")}
    _add_v2_fields(model, rec)
    validate_result_record(rec)
    try:
        raw = (json.dumps(rec, ensure_ascii=False, indent=2, allow_nan=False, sort_keys=True) + "\n").encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError, RecursionError) as error:
        raise EngineError("INVALID_RESULT_FILE", "结果不能序列化为有限UTF-8 JSON。", field="json") from error
    if len(raw) > DEFAULT_MAX_BYTES:
        raise EngineError("INVALID_RESULT_FILE", "结果文件超过默认UTF-8字节上限。", field="path")
    out = Path(path); out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_bytes(raw)
    os.replace(tmp, out)
    if csv_table:
        c = rec["coefficients"]
        with open(out.with_suffix(".csv"), "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh); w.writerow(["term", "estimate", "std_error", "t", "p", "ci_low", "ci_high"])
            for i, n in enumerate(c["names"]):
                w.writerow([n] + [("" if c[k][i] is None else repr(c[k][i])) for k in ("estimate", "std_error", "t", "p", "ci_low", "ci_high")])
    return rec


def load_result(path: str | os.PathLike[str]) -> dict[str, Any]:
    from .result_schema import read_result_document

    return read_result_document(path).data
