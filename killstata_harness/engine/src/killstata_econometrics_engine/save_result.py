"""一次保存模型结果：系数、协方差、自由度、样本掩码、聚类数与库版本。

支持 pyfixest、linearmodels（面板与 IV）、statsmodels、rdrobust 及通用结构化结果。输出不含时间戳，
使同一程序重跑得到逐字节相同的文件，这样复现检查才有意义。取不到的信息写 null 并说明原因，不猜测。"""

from __future__ import annotations

import ast
from collections.abc import Mapping, Sequence
import csv
from dataclasses import asdict, is_dataclass
import functools
import importlib.metadata as md
import json
import math
import os
import re
import site
import sys
import sysconfig
import types
from pathlib import Path
from typing import Any, Literal

from .errors import EngineError
from .result_schema import DEFAULT_MAX_BYTES, _key, is_deterministic_method, validate_result_record
from .save_result_helpers import (
    _STATSPAI_KEY_STATS_SPEC as _STATSPAI_KEY_STATS_SPEC,
    _extract_bacon_decomposition,
    _extract_fama_macbeth_extras,
    _extract_statspai_key_stats as _extract_statspai_key_stats,
    _format_key_stat as _format_key_stat,
    _validate_structured_panel,
)

__all__ = ["save_result", "save_structured_result", "load_result"]
SCHEMA_VERSION = 2
_VERSION_RE = re.compile(r"^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))*$")
_FORGED_CREDIBILITY_KEYS = frozenset({
    "credibilityTier", "credibilityLabel", "credibilityDetails",
    "verification", "verificationSummary", "oracleId", "provenance_verified",
})
_STATSPAI_PROVENANCE_META: dict[str, dict[str, Any]] = {}
_OPTIONAL_SITE_PKGS = frozenset({"arch", "lifelines", "doubleml", "spreg"})


@functools.lru_cache(maxsize=4)
def _trusted_site_roots() -> tuple[Path, ...]:
    sp_paths = sysconfig.get_paths()
    raws: list[Any] = [*site.getsitepackages(), *(sp_paths.get(k) for k in ("purelib", "platlib", "stdlib", "platstdlib"))]
    try:
        raws.append(site.getusersitepackages())
    except Exception:
        pass
    return tuple(dict.fromkeys(Path(p).resolve() for p in raws if isinstance(p, str) and p and os.path.exists(p)))


@functools.lru_cache(maxsize=128)
def _module_ast_defs(mod_file: str) -> tuple[frozenset[str], frozenset[str]]:
    try:
        tree = ast.parse(Path(mod_file).read_text(encoding="utf-8", errors="ignore"))
    except (OSError, SyntaxError):
        return frozenset(), frozenset()
    names: set[str] = set()
    cls_m: set[str] = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.ClassDef):
            names.add(n.name)
            if any(isinstance(b, (ast.FunctionDef, ast.AsyncFunctionDef)) for b in n.body):
                cls_m.add(n.name)
    return frozenset(names), frozenset(cls_m)


def _is_genuine_library_class(cls: type, pkg: str) -> bool:
    """核验模型类真实归属于已安装第三方库，彻底封堵 __module__ 伪造与模块猴补丁。"""
    mod_name, qual = getattr(cls, "__module__", None), getattr(cls, "__qualname__", None)
    if not (isinstance(mod_name, str) and isinstance(qual, str) and qual and "<locals>" not in qual):
        return False
    if mod_name != pkg and not mod_name.startswith(pkg + "."):
        return False
    pkg_mod, mod = sys.modules.get(pkg), sys.modules.get(mod_name)
    mod_file = getattr(mod, "__file__", None) if isinstance(mod, types.ModuleType) else None
    if not isinstance(pkg_mod, types.ModuleType) or not isinstance(mod_file, str) or not mod_file:
        return False
    try:
        mod_path = Path(mod_file).resolve()
        raw_roots = list(getattr(pkg_mod, "__path__", None) or []) or (
            [str(Path(pkg_mod.__file__).parent)] if isinstance(getattr(pkg_mod, "__file__", None), str) else []
        )
        pkg_roots = [Path(r).resolve() for r in raw_roots if isinstance(r, str) and r]
    except OSError:
        return False
    if not mod_path.is_file() or not pkg_roots or not any(mod_path.is_relative_to(pr) for pr in pkg_roots):
        return False
    trusted = _trusted_site_roots()
    if not any(mod_path.is_relative_to(tr) for tr in trusted):
        if pkg not in _OPTIONAL_SITE_PKGS or mod_path.is_relative_to(Path.cwd().resolve()):
            return False
        if not any(mod_path.is_relative_to(pr) and pr.parent.name == "pydeps" and any(pr.parent.glob("*.dist-info")) for pr in pkg_roots):
            return False
    cur: Any = mod
    for part in qual.split("."):
        cur = getattr(cur, part, None)
        if cur is None:
            return False
    if cur is not cls:
        return False
    allowed = (*trusted, *pkg_roots)
    has_trusted_fn = False
    for val in cls.__dict__.values():
        fns = (
            [val] if isinstance(val, types.FunctionType) else
            [val.__func__] if isinstance(val, (classmethod, staticmethod)) and isinstance(val.__func__, types.FunctionType) else
            [f for f in (val.fget, val.fset, val.fdel) if isinstance(f, types.FunctionType)] if isinstance(val, property) else []
        )
        for fn in fns:
            cf = fn.__code__.co_filename
            if isinstance(cf, str) and cf and not cf.startswith("<"):
                try:
                    if not any(Path(cf).resolve().is_relative_to(r) for r in allowed):
                        return False
                except OSError:
                    return False
                has_trusted_fn = True
    if mod_path.suffix == ".py":
        top = qual.split(".")[0]
        defs, cls_m = _module_ast_defs(str(mod_path))
        if top not in defs or (top in cls_m and not has_trusted_fn):
            return False
    return True


def _version_at_least(value: Any, minimum: tuple[int, ...]) -> bool:
    if type(value) is not str or not _VERSION_RE.fullmatch(value):
        return False
    parts = tuple(int(p) for p in value.split("."))
    length = max(len(parts), len(minimum))
    return (parts + (0,) * (length - len(parts))) >= (minimum + (0,) * (length - len(minimum)))


def _num(v: Any):
    """转为 JSON 可序列化的数；NaN/inf/bool 记为 None。"""
    if isinstance(v, bool) or getattr(type(v), "__name__", "") == "bool_":
        return None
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


def _first_str(*values: Any) -> str | None:
    """安全提取首个非空字符串，绝不对 DataFrame/Series/ndarray 调用 __bool__。"""
    for v in values:
        if isinstance(v, str):
            s = v.strip()
            if s:
                return s
    return None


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
    if library == "rdrobust":
        level = _num(getattr(model, "level", 95))
        ci_level = float(level) / 100.0 if level is not None and 0.0 < float(level) < 100.0 else 0.95
        inference["distribution"] = "normal"
        inference["df"] = None
        inference["ci_level"] = ci_level
        inference["library_config"] = {
            k: _metadata_value(getattr(model, k, None))
            for k in ("kernel", "bwselect", "vce", "p", "q", "c")
        }
        return inference
    min_ver = {"pyfixest": (0, 60, 0), "linearmodels": (7, 0), "statsmodels": (0, 15, 0)}.get(library)
    if min_ver is None or not _version_at_least(rec["library_version"], min_ver):
        return inference
    flag = None; df = None
    if library == "pyfixest":
        from pyfixest.estimation.models.feiv_ import Feiv
        from pyfixest.estimation.models.feols_ import Feols
        from pyfixest.estimation.models.fepois_ import Fepois
        model_desc = getattr(model, "model", None)
        opts = getattr(model, "options", None)
        obs_w = getattr(model, "observation_weights", None)
        vcov_obj = getattr(model, "variance_covariance", None)
        vcov_spec = getattr(vcov_obj, "spec", None)
        method_name = getattr(model_desc, "method", None)
        is_iv = getattr(model_desc, "is_iv", None)
        if type(model) is Feols and method_name == "feols" and is_iv is False:
            flag = True; df = _positive_df(getattr(vcov_obj, "df_t", None))
        elif type(model) is Feiv and method_name == "feols" and is_iv is True:
            flag = True; df = _positive_df(getattr(vcov_obj, "df_t", None))
        elif type(model) is Fepois and method_name == "fepois" and is_iv is False:
            flag = False; df = None
        else:
            return inference
        ssc_raw = getattr(opts, "ssc", None)
        ssc = asdict(ssc_raw) if is_dataclass(ssc_raw) else ssc_raw
        inference["library_config"] = {"method": method_name, "is_iv": is_iv,
            "has_weights": bool(getattr(obs_w, "is_weighted", False)),
            "vcov_type": _metadata_value(getattr(vcov_spec, "vcov_type", None)),
            "vcov_detail": _metadata_value(getattr(vcov_spec, "vcov_type_detail", None)),
            "ssc": {k: _metadata_value(ssc.get(k)) if isinstance(ssc, dict) else None
                    for k in ("k_adj", "k_fixef", "G_adj", "G_df")}}
        effective_g = getattr(vcov_obj, "G", None)
        if isinstance(effective_g, tuple):
            effective_g = list(effective_g)
        inference["small_sample"] = {
            "ssc": _metadata_value(getattr(vcov_obj, "ssc", None)),
            "df_k": _metadata_value(getattr(vcov_obj, "df_k", None)),
            "effective_G": _metadata_value(effective_g),
        }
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
    if rec["library"] == "pyfixest" and getattr(getattr(model, "observation_weights", None), "weights_type", None) == "fweights":
        rows = _safe_count(getattr(getattr(model, "sample_info", None), "n_rows", None))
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
    is_manual = rec.get("library") in ("manual_dict", "manual_dataframe", "unverified_custom")
    base_src = "caller_declared" if is_manual else "library_extracted"
    evidence = {
        "": {
            "source": "caller_declared" if is_manual else "unknown",
            "reason": (
                "对象未通过已安装第三方统计库类身份核验，降级为调用方声明，不认证为成熟库提取。"
                if rec.get("library") == "unverified_custom" else
                "由原始 DataFrame/字典传入，未携带统计库结果对象身份，不认证为成熟库提取。"
                if is_manual else "独立结果声明，未绑定受管执行；不认证对象未改或研究结论。"
            ),
        }
    }
    def declare(path, source, reason=None):
        evidence[path] = {"source": source, "reason": reason}
    for name in ("library", "library_version", "model_class", "spec", "dependent", "coefficients", "vcov",
                 "nobs", "df", "r2", "r2_within", "environment"):
        declare(_key("", name), base_src)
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
    declare("/analysis_sample/count", base_src if count is not None else "unknown", None if count is not None else reason)
    declare("/label", "caller_declared", "调用方提供的展示标签，不授予来源认证。")
    declare("/sample", "unknown", "仅旧库标签与调用方data索引比较，不能证明源行对应。")
    for name in ("nobs", "used_rows", "index"):
        declare(_key("/sample", name), base_src, "调用方传入的样本计数/索引，不认证源行。" if is_manual else "库内旧行标签/计数，不认证源行。")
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
        declare("/fixed_effects", base_src, "当前对象保存的标签，可能含库生成名，不认证原始输入列。")
        if rec["library"] == "linearmodels":
            labels = list(getattr(getattr(model.model.dependent, "index", None), "names", []))
            other = getattr(getattr(model.model, "_other_effect_cats", None), "dataframe", None)
            labels += list(other.columns) if other is not None else []
            for i, name in enumerate(rec["fixed_effects"]):
                if name not in labels:
                    declare(_key("/fixed_effects", i), "unknown", "原FE标签未保留，当前是匿名角色占位。")
    clusters = rec["clusters"]
    if clusters["note"] == "非聚类标准误":
        declare("/clusters", base_src, "当前库协方差不是聚类类型。")
    else:
        declare("/clusters", "unknown", clusters["note"] or "聚类原名/分组来源仍需独立核对。")
        raw_cv = getattr(getattr(getattr(model, "variance_covariance", None), "spec", None), "clustervar", None) if rec["library"] == "pyfixest" else None
        has_named_vars = rec["library"] == "pyfixest" and bool(
            ([raw_cv.strip()] if raw_cv.strip() else []) if isinstance(raw_cv, str) else list(raw_cv or [])
        )
        declare("/clusters/variables", "library_extracted" if has_named_vars else ("caller_declared" if is_manual else "unknown"),
                None if has_named_vars else "未认证原聚类变量名，当前名称仅为匿名维度。")
        for name, value in clusters["counts"].items():
            declare(_key("/clusters/counts", name), base_src if value is not None else "unknown",
                    None if value is not None else "实际分组信息不足，不能借caller参数补组数。")
    inference = rec["inference"]
    if rec.get("inference_mode") == "deterministic":
        declare("/inference", base_src, "确定性非抽样分解/指标结果（inference_mode='deterministic'），无抽样推断分布。")
    else:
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
    if "panel" in rec and isinstance(rec["panel"], dict):
        if "entities" in rec["panel"]:
            declare("/panel/entities", base_src if rec["panel"]["entities"] is not None else "unknown",
                    None if rec["panel"]["entities"] is not None else "库内entity计数不是非负安全整数，不能取整猜测。")
        if "periods" in rec["panel"]:
            declare("/panel/periods", base_src if rec["panel"]["periods"] is not None else "unknown",
                    None if rec["panel"]["periods"] is not None else "库内period计数不是正安全整数，不能取整猜测。")
    if isinstance(rec.get("extra"), dict) and isinstance(rec["extra"].get("key_stats"), list):
        declare("/extra/key_stats", "library_extracted", "模型对象提取的关键诊断与汇总统计量。")
    rec["evidence"] = evidence


def _from_pyfixest(m: Any, data: Any, cluster: Any) -> dict:
    import pandas as pd
    model_desc = getattr(m, "model", None)
    vcov_obj = getattr(m, "variance_covariance", None)
    vcov_spec = getattr(vcov_obj, "spec", None)
    sample_info = getattr(m, "sample_info", None)
    fitstat = getattr(m, "fitstat", None)
    coeftable = getattr(m, "coeftable", None)
    collin = getattr(m, "collinearity", None)
    raw_names = getattr(collin, "coefnames", None)
    names = [str(n) for n in (raw_names if raw_names is not None else m._coefnames)]
    ci = m.confint()
    fe_tuple = getattr(model_desc, "fixed_effects", None)
    fixed_effects = [str(t).strip() for t in fe_tuple if str(t).strip()] if fe_tuple is not None else []
    nobs = int(sample_info.n_obs if sample_info is not None else m._N)
    is_did2s = getattr(model_desc, "method", None) == "did2s"
    raw_depvar = getattr(model_desc, "depvar", None)
    depvar = (
        raw_depvar[:-4]
        if (is_did2s and isinstance(raw_depvar, str) and len(raw_depvar) > 4 and raw_depvar.endswith("_hat"))
        else raw_depvar
    )
    rec = {
        "library": "pyfixest", "library_version": _version("pyfixest"), "model_class": type(m).__name__,
        **({"method": "did2s"} if is_did2s else {}),
        "spec": getattr(model_desc, "model_name", None) or getattr(m, "_fml", None),
        "dependent": depvar,
        "coefficients": {
            "names": names,
            "estimate": _list(coeftable.estimate if coeftable is not None else m._beta_hat),
            "std_error": _list(coeftable.se if coeftable is not None else m._se),
            "t": _list(coeftable.tstat if coeftable is not None else m._tstat),
            "p": _list(coeftable.pvalue if coeftable is not None else m._pvalue),
            "ci_low": _list(ci.iloc[:, 0]),
            "ci_high": _list(ci.iloc[:, 1]),
        },
        "vcov": {
            "names": names,
            "matrix": _matrix(vcov_obj.vcov if vcov_obj is not None else m._vcov),
            "type": str(getattr(vcov_spec, "vcov_type", None)),
            "detail": str(getattr(vcov_spec, "vcov_type_detail", None)),
        },
        "nobs": nobs,
        "df": {"t_dist": _num(getattr(vcov_obj, "df_t", None)), "k": int(getattr(m, "_k", len(names)))},
        "fixed_effects": fixed_effects,
        "r2": _num(getattr(fitstat, "r2", None)),
        "r2_within": _num(getattr(fitstat, "r2_within", None)),
    }
    raw_cv = getattr(vcov_spec, "clustervar", None)
    cv = ([raw_cv.strip()] if raw_cv.strip() else []) if isinstance(raw_cv, str) else [str(c) for c in (raw_cv or ()) if str(c).strip()]
    vcov_label = f"{getattr(vcov_spec, 'vcov_type', '')} {getattr(vcov_spec, 'vcov_type_detail', '')}".lower()
    is_clustered = bool(cv) or ("crv" in vcov_label) or ("cluster" in vcov_label)
    if is_clustered:
        if cv:
            n_rows = getattr(sample_info, "n_rows", None)
            fit_df = getattr(m, "_data", None)
            actual = isinstance(fit_df, pd.DataFrame) and n_rows is not None and len(fit_df) == n_rows
            # _G可能是SSC的min有效组数；只从实际拟合样本的分组计算各维count。
            counts = {str(c): (_n_unique(fit_df[c]) or None) if actual and c in fit_df.columns else None for c in cv}
            note = None if counts and all(n is not None for n in counts.values()) else "实际聚类分组信息未保留，部分组数未知。"
            rec["clusters"] = {"variables": cv, "counts": counts, "note": note}
        else:
            raw_g = getattr(vcov_obj, "G", None)
            g_val = raw_g[0] if isinstance(raw_g, (list, tuple)) and len(raw_g) == 1 else raw_g
            g_count = _safe_count(g_val) if getattr(model_desc, "method", None) == "did2s" and not isinstance(g_val, (list, tuple)) else None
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
    fit_df_out = getattr(m, "_data", None)
    used_index = fit_df_out.index if isinstance(fit_df_out, pd.DataFrame) else None
    return rec, used_index


def _from_linearmodels(r: Any, data: Any, cluster: Any) -> dict:
    import numpy as np
    cls = type(r).__name__
    names = [str(n) for n in r.params.index]
    ci = r.conf_int()
    dep_raw = (
        getattr(getattr(r.model, "dependent", None), "vars", None)
        or getattr(getattr(r.model, "dependent", None), "cols", None)
        or [None]
    )
    dep_name = str(dep_raw[0]) if len(dep_raw) > 0 and dep_raw[0] is not None else None
    rec = {
        "library": "linearmodels", "library_version": _version("linearmodels"), "model_class": cls,
        "spec": getattr(getattr(r.model, "formula", None), "__str__", lambda: None)() if getattr(r.model, "formula", None) else None,
        "dependent": dep_name,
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


def _from_rdrobust(r: Any, data: Any, cluster: Any) -> tuple[dict, Any]:
    coef_df = getattr(r, "coef", None)
    se_df = getattr(r, "se", None)
    z_df = getattr(r, "z", None)
    pv_df = getattr(r, "pv", None)
    ci_df = getattr(r, "ci", None)
    n_pair = getattr(r, "N", None)
    if any(v is None for v in (coef_df, se_df, z_df, pv_df, ci_df, n_pair)):
        raise EngineError("UNSUPPORTED_RESULT", "rdrobust 结果对象缺少标准属性。", field="model")
    names = [str(n) for n in coef_df.index]
    est = _list(coef_df.iloc[:, 0])
    se = _list(se_df.iloc[:, 0])
    z_vals = _list(z_df.iloc[:, 0])
    p_vals = _list(pv_df.iloc[:, 0])
    ci_lo = _list(ci_df.iloc[:, 0])
    ci_hi = _list(ci_df.iloc[:, 1])
    k = len(names)
    vcov_mat = [
        [(se[i] ** 2 if i == j and se[i] is not None else None) for j in range(k)]
        for i in range(k)
    ]
    nobs = sum(int(x) for x in n_pair)
    n_clust = _safe_count(getattr(r, "n_clust", None))
    if n_clust is not None and 0 < n_clust <= nobs:
        clusters = {
            "variables": ["(clusters)"],
            "counts": {"(clusters)": n_clust},
            "note": "聚类标准误；rdrobust 未保留聚类变量名，采用匿名维度。",
        }
    else:
        clusters = {"variables": [], "counts": {}, "note": "非聚类标准误"}
    rec = {
        "library": "rdrobust",
        "library_version": _version("rdrobust"),
        "model_class": type(r).__name__,
        "spec": getattr(r, "rdmodel", None),
        "dependent": None,
        "coefficients": {
            "names": names,
            "estimate": est,
            "std_error": se,
            "t": z_vals,
            "p": p_vals,
            "ci_low": ci_lo,
            "ci_high": ci_hi,
        },
        "vcov": {
            "names": names,
            "matrix": vcov_mat,
            "type": str(getattr(r, "vce", "NN")),
            "detail": f"kernel={getattr(r, 'kernel', None)}, bwselect={getattr(r, 'bwselect', None)}",
        },
        "nobs": nobs,
        "df": {
            "cutoff": _num(getattr(r, "c", None)),
            "poly_order": _safe_count(getattr(r, "p", None)),
        },
        "fixed_effects": [],
        "clusters": clusters,
        "r2": None,
        "r2_within": None,
    }
    return rec, None


def _from_arch(r: Any, data: Any, cluster: Any) -> tuple[dict, Any]:
    params = getattr(r, "params", None)
    bse = getattr(r, "std_err", None)
    tvalues = getattr(r, "tvalues", None)
    pvalues = getattr(r, "pvalues", None)
    conf_int = getattr(r, "conf_int", None)
    cov = getattr(r, "param_cov", getattr(r, "cov", None))
    nobs = getattr(r, "nobs", None)
    if any(v is None for v in (params, bse, tvalues, pvalues, conf_int, cov, nobs)):
        raise EngineError("UNSUPPORTED_RESULT", "arch 结果对象缺少标准属性。", field="model")
    ci = conf_int()
    names = [str(n) for n in getattr(params, "index", [f"x{i}" for i in range(len(params))])]
    rec = {
        "library": "arch",
        "library_version": _version("arch"),
        "model_class": type(r).__name__,
        "spec": getattr(getattr(r, "model", None), "name", None),
        "dependent": getattr(getattr(getattr(r, "model", None), "y", None), "name", None),
        "coefficients": {
            "names": names,
            "estimate": _list(params),
            "std_error": _list(bse),
            "t": _list(tvalues),
            "p": _list(pvalues),
            "ci_low": _list(ci.iloc[:, 0] if hasattr(ci, "iloc") else ci[:, 0]),
            "ci_high": _list(ci.iloc[:, 1] if hasattr(ci, "iloc") else ci[:, 1]),
        },
        "vcov": {
            "names": names,
            "matrix": _matrix(cov),
            "type": str(getattr(r, "cov_type", "robust")),
            "detail": None,
        },
        "nobs": int(nobs),
        "df": {"k": len(names)},
        "fixed_effects": [],
        "clusters": {"variables": [], "counts": {}, "note": "非聚类标准误"},
        "r2": _num(getattr(r, "rsquared", None)),
        "r2_within": None,
    }
    return rec, None


def _from_lifelines(r: Any, data: Any, cluster: Any) -> tuple[dict, Any]:
    params = getattr(r, "params_", None)
    bse = getattr(r, "standard_errors_", None)
    summary_df = getattr(r, "summary", None)
    ci_df = getattr(r, "confidence_intervals_", None)
    cov_df = getattr(r, "variance_matrix_", None)
    if any(v is None for v in (params, bse, summary_df, ci_df, cov_df)):
        raise EngineError("UNSUPPORTED_RESULT", "lifelines 结果对象缺少标准属性。", field="model")
    names = [str(n) for n in params.index]
    nobs = getattr(r, "_n_examples", None)
    if nobs is None and getattr(r, "event_observed", None) is not None:
        nobs = len(r.event_observed)
    if nobs is None:
        raise EngineError("UNSUPPORTED_RESULT", "lifelines 结果对象缺少观测数。", field="model")
    z_col = summary_df["z"] if "z" in summary_df.columns else [None] * len(names)
    p_col = summary_df["p"] if "p" in summary_df.columns else [None] * len(names)
    rec = {
        "library": "lifelines",
        "library_version": _version("lifelines"),
        "model_class": type(r).__name__,
        "spec": getattr(r, "formula", None),
        "dependent": getattr(r, "duration_col", None),
        "coefficients": {
            "names": names,
            "estimate": _list(params),
            "std_error": _list(bse),
            "t": _list(z_col) if "z" in summary_df.columns else [None] * len(names),
            "p": _list(p_col) if "p" in summary_df.columns else [None] * len(names),
            "ci_low": _list(ci_df.iloc[:, 0]),
            "ci_high": _list(ci_df.iloc[:, 1]),
        },
        "vcov": {
            "names": names,
            "matrix": _matrix(cov_df),
            "type": "robust" if getattr(r, "robust", False) else "hessian",
            "detail": None,
        },
        "nobs": int(nobs),
        "df": {"k": len(names)},
        "fixed_effects": [],
        "clusters": {"variables": [], "counts": {}, "note": "非聚类标准误"},
        "r2": None,
        "r2_within": None,
    }
    return rec, None


def _from_doubleml(r: Any, data: Any, cluster: Any) -> tuple[dict, Any]:
    coef = getattr(r, "coef", None)
    se = getattr(r, "se", None)
    t_stat = getattr(r, "t_stat", None)
    pval = getattr(r, "pval", None)
    confint = getattr(r, "confint", None)
    n_obs = getattr(r, "n_obs", getattr(getattr(r, "_dml_data", None), "n_obs", None))
    if any(v is None for v in (coef, se, t_stat, pval, confint, n_obs)):
        raise EngineError("UNSUPPORTED_RESULT", "doubleml 结果对象缺少标准属性。", field="model")
    ci = confint()
    x_cols = getattr(getattr(r, "_dml_data", None), "d_cols", None)
    est = _list(coef)
    se_list = _list(se)
    names = [str(c) for c in x_cols] if x_cols is not None and len(x_cols) == len(est) else [f"theta_{i}" for i in range(len(est))]
    k = len(names)
    vcov_mat = [[(se_list[i] ** 2 if i == j and se_list[i] is not None else None) for j in range(k)] for i in range(k)]
    rec = {
        "library": "doubleml",
        "library_version": _version("doubleml"),
        "model_class": type(r).__name__,
        "spec": None,
        "dependent": getattr(getattr(r, "_dml_data", None), "y_col", None),
        "coefficients": {
            "names": names,
            "estimate": est,
            "std_error": se_list,
            "t": _list(t_stat),
            "p": _list(pval),
            "ci_low": _list(ci.iloc[:, 0] if hasattr(ci, "iloc") else ci[:, 0]),
            "ci_high": _list(ci.iloc[:, 1] if hasattr(ci, "iloc") else ci[:, 1]),
        },
        "vcov": {"names": names, "matrix": vcov_mat, "type": "orthogonal_score", "detail": None},
        "nobs": int(n_obs),
        "df": {"k": k},
        "fixed_effects": [],
        "clusters": {"variables": [], "counts": {}, "note": "非聚类标准误"},
        "r2": None,
        "r2_within": None,
    }
    return rec, None


def _from_spreg(r: Any, data: Any, cluster: Any) -> tuple[dict, Any]:
    betas = getattr(r, "betas", None)
    std_err = getattr(r, "std_err", None)
    z_stat = getattr(r, "z_stat", None)
    vm = getattr(r, "vm", None)
    n_obs = getattr(r, "n", None)
    name_x = getattr(r, "name_x", None)
    if any(v is None for v in (betas, std_err, z_stat, vm, n_obs, name_x)):
        raise EngineError("UNSUPPORTED_RESULT", "spreg 结果对象缺少标准属性。", field="model")
    est = _list(betas)
    se_list = _list(std_err)
    names = [str(n) for n in name_x][:len(est)]
    t_vals = [_num(pair[0]) for pair in z_stat][:len(est)]
    p_vals = [_num(pair[1]) for pair in z_stat][:len(est)]
    ci_lo = [e - 1.96 * s if e is not None and s is not None else None for e, s in zip(est, se_list)]
    ci_hi = [e + 1.96 * s if e is not None and s is not None else None for e, s in zip(est, se_list)]
    rec = {
        "library": "spreg",
        "library_version": _version("spreg"),
        "model_class": type(r).__name__,
        "spec": None,
        "dependent": getattr(r, "name_y", None),
        "coefficients": {
            "names": names,
            "estimate": est,
            "std_error": se_list,
            "t": t_vals,
            "p": p_vals,
            "ci_low": ci_lo,
            "ci_high": ci_hi,
        },
        "vcov": {"names": names, "matrix": [row[:len(est)] for row in _matrix(vm)[:len(est)]], "type": "spatial", "detail": None},
        "nobs": int(n_obs),
        "df": {"k": len(names)},
        "fixed_effects": [],
        "clusters": {"variables": [], "counts": {}, "note": "非聚类标准误"},
        "r2": _num(getattr(r, "pr2", getattr(r, "r2", None))),
        "r2_within": None,
    }
    return rec, None


def _extract_statspai_table(df: Any) -> tuple[list[str], list[Any], list[Any], list[Any], list[Any], list[Any], list[Any]] | None:
    cols = set(getattr(df, "columns", ()))
    if not cols or len(df) == 0:
        return None
    name_col = next((c for c in ("variable", "term", "parameter", "effect") if c in cols), None)
    est_col = next((c for c in ("coefficient", "estimate", "coef") if c in cols), None)
    if name_col is None or est_col is None:
        return None
    # sp.aggte(cs, type="simple").tidy() 同时输出 type="main"(ATT) 与 type="group_time"(att) 两条相同汇总行，去重保留 main
    if "type" in cols and len(df) == 2:
        try:
            types = [str(v).strip().lower() for v in df["type"]]
            terms = [str(v).strip() for v in df[name_col]]
            ests_raw = _list(df[est_col])
            se_c = next((c for c in ("se", "std_error", "stderr") if c in cols), None)
            ses_raw = _list(df[se_c]) if se_c is not None else [None, None]
            if (
                types == ["main", "group_time"]
                and terms[0].lower() == "att"
                and terms[1].lower() == "att"
                and ests_raw[0] is not None
                and ests_raw[1] is not None
                and abs(float(ests_raw[0]) - float(ests_raw[1])) <= 1e-12
                and (
                    (ses_raw[0] is None and ses_raw[1] is None)
                    or (ses_raw[0] is not None and ses_raw[1] is not None and abs(float(ses_raw[0]) - float(ses_raw[1])) <= 1e-12)
                )
            ):
                df = df.iloc[:1]
        except Exception:
            pass
    raw_names = [str(n).strip() or f"term_{i}" for i, n in enumerate(df[name_col])]
    seen: dict[str, int] = {}
    names: list[str] = []
    for n in raw_names:
        cnt = seen.get(n, 0) + 1
        seen[n] = cnt
        names.append(n if cnt == 1 else f"{n}#{cnt}")
    k = len(names)
    est = _list(df[est_col])
    se_col = next((c for c in ("se", "std_error", "stderr") if c in cols), None)
    t_col = next((c for c in ("z", "t", "statistic", "t_stat", "z_stat") if c in cols), None)
    p_col = next((c for c in ("pvalue", "p_value", "pval", "p") if c in cols), None)
    lo_col = next((c for c in ("ci_lower", "conf_low", "ci_low", "lb") if c in cols), None)
    hi_col = next((c for c in ("ci_upper", "conf_high", "ci_high", "ub") if c in cols), None)
    se_list = _list(df[se_col]) if se_col is not None else [None] * k
    t_vals = _list(df[t_col]) if t_col is not None else [None] * k
    p_vals = _list(df[p_col]) if p_col is not None else [None] * k
    ci_lo = _list(df[lo_col]) if lo_col is not None else [None] * k
    ci_hi = _list(df[hi_col]) if hi_col is not None else [None] * k
    return names, est, se_list, t_vals, p_vals, ci_lo, ci_hi


def _extract_statspai_fallback_coefs(
    r: Any,
    to_dict_val: dict[str, Any] | None,
) -> tuple[list[str], list[Any], list[Any], list[Any], list[Any], list[Any], list[Any]] | None:
    glance_fn = getattr(r, "glance", None)
    if callable(glance_fn):
        try:
            gdf = glance_fn()
            extracted = _extract_statspai_table(gdf)
            if extracted is not None and any(v is not None for v in extracted[1]):
                return extracted
        except Exception:
            pass

    src: dict[str, Any] = {}
    if isinstance(r, dict):
        src.update({k: v for k, v in r.items() if isinstance(k, str) and k not in _FORGED_CREDIBILITY_KEYS})
    if isinstance(to_dict_val, dict):
        for k, v in to_dict_val.items():
            if isinstance(k, str) and k not in _FORGED_CREDIBILITY_KEYS and k not in src:
                src[k] = v

    def _get(key: str) -> Any:
        if key in src:
            return src[key]
        return getattr(r, key, None)

    def _finite(val: Any) -> float | None:
        if isinstance(val, bool):
            return None
        return _num(val)

    def _ci_pair(val: Any) -> tuple[float | None, float | None]:
        if isinstance(val, (list, tuple)) and len(val) == 2:
            lo, hi = _finite(val[0]), _finite(val[1])
            if lo is not None and hi is not None:
                return (lo, hi) if lo <= hi else (hi, lo)
        return None, None

    # 1. OsterBoundsResult / sensitivity bounds style
    oster_keys = [k for k in ("beta_adjusted", "beta_long", "delta_star") if _finite(_get(k)) is not None]
    if oster_keys:
        names = list(oster_keys)
        est = [_finite(_get(k)) for k in oster_keys]
        k = len(names)
        return names, est, [None] * k, [None] * k, [None] * k, [None] * k, [None] * k

    # 2. RITestResult style (observed + p_value)
    obs_val = _finite(_get("observed"))
    if obs_val is not None:
        pv = _finite(_get("p_value"))
        if pv is None:
            pv = _finite(_get("pvalue"))
        return ["observed"], [obs_val], [None], [None], [pv], [None], [None]

    # 3. Generic scalar estimate / att / ate / stat
    for key in ("att", "ate", "estimate", "beta_hat", "beta", "stat", "statistic"):
        val = _finite(_get(key))
        if val is not None:
            se_v = next((_finite(_get(sk)) for sk in ("se", "std_error", "se_cluster") if _finite(_get(sk)) is not None), None)
            t_v = next((_finite(_get(tk)) for tk in ("t_stat", "t", "z", "statistic") if tk != key and _finite(_get(tk)) is not None), None)
            p_v = next((_finite(_get(pk)) for pk in ("p_boot", "p_value", "pvalue", "p") if _finite(_get(pk)) is not None), None)
            lo_v, hi_v = _ci_pair(_get("ci_boot"))
            if lo_v is None:
                lo_v, hi_v = _ci_pair(_get("ci"))
            if lo_v is None:
                lo_v, hi_v = _ci_pair(_get("identified_set"))
            return [key], [val], [se_v], [t_v], [p_v], [lo_v], [hi_v]

    # OaxacaResult 等分解结果：从 overall 字典提取总差异/可解释/不可解释项
    overall = getattr(r, "overall", None)
    if isinstance(overall, dict) and any(_num(overall.get(k)) is not None for k in ("gap", "explained", "unexplained")):
        oax_names, oax_est, oax_se, oax_t, oax_p, oax_lo, oax_hi = [], [], [], [], [], [], []
        for k in ("gap", "explained", "unexplained", "endowments", "coefficients", "interaction"):
            v = _num(overall.get(k))
            if v is None:
                continue
            se_v = _num(overall.get(f"{k}_se"))
            oax_names.append(k)
            oax_est.append(v)
            oax_se.append(se_v)
            oax_t.append(v / se_v if (se_v is not None and se_v > 0) else None)
            oax_p.append(None)
            oax_lo.append(v - 1.96 * se_v if (se_v is not None and se_v > 0) else None)
            oax_hi.append(v + 1.96 * se_v if (se_v is not None and se_v > 0) else None)
        if oax_names:
            return oax_names, oax_est, oax_se, oax_t, oax_p, oax_lo, oax_hi

    # CausalForest 等机器学习因果估计器：自动调用 .ate() 提取 ATE
    ate_fn = getattr(r, "ate", None)
    if callable(ate_fn):
        try:
            ate_res = ate_fn()
            d = getattr(ate_res, "detail", None)
            d_map = d if isinstance(d, dict) else {}
            est_v = _num(d_map.get("estimate", getattr(ate_res, "estimate", None)))
            if est_v is not None:
                se_v = _num(getattr(ate_res, "se", d_map.get("se")))
                p_v = _num(getattr(ate_res, "pvalue", d_map.get("pvalue")))
                lo_v, hi_v = _ci_pair(getattr(ate_res, "ci", None))
                if lo_v is None:
                    lo_v = _num(d_map.get("ci_low"))
                    hi_v = _num(d_map.get("ci_high"))
                t_v = est_v / se_v if (se_v is not None and se_v > 0) else None
                return ["ATE"], [est_v], [se_v], [t_v], [p_v], [lo_v], [hi_v]
        except Exception:
            pass

    # 通用带 .params (Series/dict) + .std_errors/.bse/.se 的统计/长尾结果对象兜底
    raw_params = getattr(r, "params", None)
    if raw_params is not None and not callable(raw_params):
        try:
            import numpy as np
            import pandas as pd
            if isinstance(raw_params, pd.Series):
                p_items = [(idx, str(idx), _num(val)) for idx, val in raw_params.items()]
            elif isinstance(raw_params, dict):
                p_items = [(k, str(k), _num(val)) for k, val in raw_params.items()]
            else:
                p_items = []
            valid_items = [(pos, orig_k, k, v) for pos, (orig_k, k, v) in enumerate(p_items) if k.strip() and v is not None]
            if valid_items:
                raw_se = next((v for a in ("std_errors", "bse", "se") if (v := getattr(r, a, None)) is not None), None)
                raw_pv = next((v for a in ("pvalues", "p_values") if (v := getattr(r, a, None)) is not None), None)

                def _lookup_metric(obj: Any, orig_key: Any, key: str, idx_pos: int) -> float | None:
                    if obj is None or callable(obj):
                        return None
                    if isinstance(obj, pd.Series):
                        return _num(obj.loc[orig_key]) if orig_key in obj.index else (_num(obj.loc[key]) if key in obj.index else None)
                    if isinstance(obj, dict):
                        return _num(obj[orig_key]) if orig_key in obj else (_num(obj[key]) if key in obj else None)
                    if isinstance(obj, np.ndarray) and obj.ndim == 1 and idx_pos < obj.shape[0]:
                        return _num(obj[idx_pos])
                    if isinstance(obj, (list, tuple)) and idx_pos < len(obj):
                        return _num(obj[idx_pos])
                    return None

                g_names, g_est, g_se, g_t, g_p, g_lo, g_hi = [], [], [], [], [], [], []
                for orig_pos, orig_k, k, v in valid_items:
                    se_v = _lookup_metric(raw_se, orig_k, k, orig_pos)
                    p_v = _lookup_metric(raw_pv, orig_k, k, orig_pos)
                    pos_se = se_v is not None and se_v > 0
                    g_names.append(k); g_est.append(v); g_se.append(se_v)
                    g_t.append(v / se_v if pos_se else None); g_p.append(p_v)
                    g_lo.append(v - 1.96 * se_v if pos_se else None); g_hi.append(v + 1.96 * se_v if pos_se else None)
                return g_names, g_est, g_se, g_t, g_p, g_lo, g_hi
        except Exception:
            pass

    return None


def _from_statspai(r: Any, data: Any, cluster: Any, *, genuine: bool = True) -> tuple[dict, Any]:
    tidy_df = None
    tidy_fn = getattr(r, "tidy", None)
    if callable(tidy_fn):
        try:
            tidy_df = tidy_fn()
        except Exception:
            tidy_df = None

    to_dict_val: dict[str, Any] | None = None
    to_dict_fn = getattr(r, "to_dict", None)
    if callable(to_dict_fn):
        try:
            raw_td = to_dict_fn()
            to_dict_val = raw_td if isinstance(raw_td, dict) else None
        except Exception:
            to_dict_val = None
    elif isinstance(r, dict):
        to_dict_val = dict(r)

    bacon_parsed = _extract_bacon_decomposition(r, to_dict_val)
    if bacon_parsed is not None:
        extracted, extra_bacon, bacon_stats, bacon_n_units = bacon_parsed
    else:
        extra_bacon, bacon_stats, bacon_n_units = None, [], None
        detail_df = getattr(r, "detail", None)
        detail_extracted = _extract_statspai_table(detail_df) if detail_df is not None else None
        tidy_extracted = _extract_statspai_table(tidy_df) if tidy_df is not None else None

        extracted = None
        if detail_extracted is not None and (tidy_extracted is None or len(detail_extracted[0]) > len(tidy_extracted[0])):
            extracted = detail_extracted
        elif tidy_extracted is not None:
            extracted = tidy_extracted
        else:
            for alt_attr in ("summary_df", "table", "results_df"):
                alt_df = getattr(r, alt_attr, None)
                if alt_df is not None:
                    alt_extracted = _extract_statspai_table(alt_df)
                    if alt_extracted is not None:
                        extracted = alt_extracted
                        break
            if extracted is None:
                extracted = _extract_statspai_fallback_coefs(r, to_dict_val)

    if extracted is None or not extracted[0] or all(v is None for v in extracted[1]):
        raise EngineError("UNSUPPORTED_RESULT", "statspai 结果对象缺少标准系数表。", field="model")

    names, est, se_list, t_vals, p_vals, ci_lo, ci_hi = extracted
    k = len(names)

    vcov_mat: list[list[Any]] | None = None
    for attr in ("cov_params", "vcov"):
        cand = getattr(r, attr, None)
        if cand is None:
            continue
        try:
            mat_obj = cand() if callable(cand) else cand
            if mat_obj is not None:
                mat = _matrix(mat_obj)
                if len(mat) == k and all(len(row) == k for row in mat):
                    vcov_mat = mat
                    break
        except Exception:
            continue
    if vcov_mat is None:
        vcov_mat = [[(se_list[i] ** 2 if i == j and se_list[i] is not None else None) for j in range(k)] for i in range(k)]

    model_info, data_info = getattr(r, "model_info", None), getattr(r, "data_info", None)
    info = model_info if isinstance(model_info, dict) else {}
    dinfo = data_info if isinstance(data_info, dict) else {}
    n_direct = _safe_count(getattr(r, "n", None))
    n_tr, n_co = _safe_count(getattr(r, "n_treated", None)), _safe_count(getattr(r, "n_control", None))
    sp_n, sp_t = _safe_count(getattr(r, "N", None)), _safe_count(getattr(r, "T", None))
    td_inputs = to_dict_val.get("inputs") if isinstance(to_dict_val, dict) else None
    nobs = next(
        (v for v in (
            _safe_count(getattr(r, "n_obs", None)), _safe_count(getattr(r, "nobs", None)),
            n_direct if n_direct and n_direct > 0 else None,
            _safe_count(dinfo.get("nobs", info.get("n_obs", info.get("nobs", info.get("n"))))),
            _safe_count(getattr(r, "n_total_on_support", None)),
            (n_tr + n_co) if (n_tr is not None and n_co is not None) else None,
            _safe_count(to_dict_val.get("n_obs", to_dict_val.get("nobs", to_dict_val.get("n")))) if isinstance(to_dict_val, dict) else None,
            _safe_count(td_inputs.get("n")) if isinstance(td_inputs, dict) else None,
            (sp_n * sp_t) if (sp_n and sp_t and sp_n > 0 and sp_t > 0) else None,
        ) if v is not None),
        None,
    )
    if nobs is None:
        for resid_attr in ("resid", "residuals"):
            resid_obj = getattr(r, resid_attr, None)
            if resid_obj is not None and hasattr(resid_obj, "__len__"):
                try:
                    n_res = _safe_count(len(resid_obj))
                    if n_res is not None and n_res > 0:
                        nobs = n_res
                        break
                except Exception:
                    pass
    if nobs is None and data is not None and hasattr(data, "__len__"):
        try:
            nobs = _safe_count(len(data))
        except Exception:
            nobs = None

    spec = _first_str(getattr(r, "method", None), info.get("formula"), info.get("model_type")) or type(r).__name__
    call_rec = getattr(r, "_statspai_call", None)
    call_kwargs, call_args = getattr(call_rec, "kwargs", None), getattr(call_rec, "args", None)
    prov = getattr(r, "_provenance", None)
    prov_params = getattr(prov, "params", None) if prov is not None else None
    prov_fn = _first_str(getattr(prov, "function", None))
    call_fn = _first_str(getattr(call_rec, "function", None)) or (prov_fn.rsplit(".", 1)[-1] if prov_fn else None)
    prov_run_id = _first_str(getattr(prov, "run_id", None))
    upstream_run_id = _first_str(prov_params.get("upstream_run_id")) if isinstance(prov_params, dict) else None
    upstream_meta = _STATSPAI_PROVENANCE_META.get(upstream_run_id, {}) if (genuine and upstream_run_id) else {}
    call_dep = None
    for src_d in (call_kwargs, prov_params):
        if call_dep is None and isinstance(src_d, dict):
            call_dep = _first_str(*(src_d.get(kname) for kname in ("y", "yname", "outcome", "depvar")))
    if call_dep is None and isinstance(call_args, (list, tuple)) and call_args:
        a0_prov = getattr(getattr(call_args[0], "_provenance", None), "params", None)
        if isinstance(a0_prov, dict):
            call_dep = _first_str(*(a0_prov.get(kname) for kname in ("y", "yname", "outcome", "depvar")))
    if call_dep is None and genuine and call_fn and isinstance(call_args, (list, tuple)) and call_args:
        try:
            import inspect
            import statspai as _sp

            target_fn = getattr(_sp, call_fn, None)
            if callable(target_fn):
                bound = inspect.signature(target_fn).bind_partial(*call_args, **(call_kwargs if isinstance(call_kwargs, dict) else {}))
                call_dep = _first_str(*(bound.arguments.get(kname) for kname in ("y", "yname", "outcome", "depvar")))
        except Exception:
            pass
    formula_raw = info.get("formula")
    if not isinstance(formula_raw, str) and isinstance(call_args, (list, tuple)):
        formula_raw = next((a for a in call_args if isinstance(a, str) and "~" in a), None)
    formula_lhs = formula_raw.split("~", 1)[0].strip() if isinstance(formula_raw, str) and "~" in formula_raw else None
    td_y = _first_str(to_dict_val.get("y"), to_dict_val.get("outcome")) if isinstance(to_dict_val, dict) else None
    dependent = _first_str(
        getattr(r, "dependent", None), getattr(r, "outcome", None), getattr(r, "dep_var", None),
        dinfo.get("dependent_var"), call_dep, upstream_meta.get("dependent"),
        info.get("dependent"), info.get("y"), info.get("yname"), td_y, formula_lhs,
    )

    conv_dict = info.get("conventions") if isinstance(info.get("conventions"), dict) else {}
    vcov_type = _first_str(
        getattr(r, "se_type", None), info.get("se_type"), info.get("vcov_type"), info.get("vce"),
        info.get("robust"), info.get("se_method"), conv_dict.get("se_method"),
    )
    if info.get("bstrap") is True:
        vcov_type = "multiplier_bootstrap"
    elif vcov_type is None and info.get("vcov_source") == "influence_functions":
        vcov_type = "influence_function"

    df_map: dict[str, Any] = {"k": k}
    df_resid = _num(getattr(r, "df_resid", dinfo.get("df_resid", info.get("df_resid"))))
    if df_resid is not None:
        df_map["resid"] = df_resid

    raw_cvars = info.get("clustervars") or (prov_params.get("clustervars") if isinstance(prov_params, dict) else None)
    cvar_first = raw_cvars[0] if isinstance(raw_cvars, (list, tuple)) and raw_cvars else (raw_cvars if isinstance(raw_cvars, str) else None)
    se_cl_m = re.search(r"cluster[-_\s]*robust\s+on\s+([A-Za-z0-9_.\-\u4e00-\u9fff]+)", str(info.get("se_type") or ""), re.I)
    explicit_cname = _first_str(
        info.get("cluster"), info.get("clustervar"), cvar_first,
        prov_params.get("cluster") if isinstance(prov_params, dict) else None,
        se_cl_m.group(1) if se_cl_m else None,
    )
    unit_cname = _first_str(explicit_cname, upstream_meta.get("cluster"), prov_params.get("i") if isinstance(prov_params, dict) else None)
    n_clust = _safe_count(info.get("n_clusters", getattr(r, "n_clusters", None)))
    is_clustered_or_boot = bool(
        explicit_cname or info.get("bstrap") is True or info.get("vcov_source") == "influence_functions"
        or info.get("se_method") in ("multiplier", "bootstrap") or call_fn in ("aggte", "callaway_santanna")
        or any(tok in str(vcov_type or "").lower() for tok in ("cluster", "boot", "multiplier", "influence"))
    )
    if n_clust is not None and n_clust > 0 and (nobs is None or n_clust <= nobs):
        cname = unit_cname or "(clusters)"
        clusters = {"variables": [cname], "counts": {cname: n_clust}, "note": "聚类标准误（来自 statspai 模型元数据）。"}
    elif is_clustered_or_boot:
        n_units = _safe_count(info.get("n_units"))
        if n_units is None:
            inf_arr = getattr(r, "_influence_funcs", None)
            if inf_arr is not None and hasattr(inf_arr, "shape") and len(inf_arr.shape) >= 1:
                n_units = _safe_count(inf_arr.shape[0])
        cname = unit_cname or "(units)"
        if not cvar_first and n_units is not None and n_units > 0 and (nobs is None or n_units <= nobs):
            clusters = {"variables": [cname], "counts": {cname: n_units}, "note": "单元聚类/影响函数自助标准误（来自 statspai 模型元数据）。"}
        else:
            clusters = {"variables": [cname] if unit_cname else [], "counts": {}, "note": "聚类/自助推断标准误（来自 statspai 模型元数据，未直接提供精确簇数）。"}
    else:
        clusters = {"variables": [], "counts": {}, "note": "非聚类标准误"}
    if clusters["variables"] and (vcov_type is None or vcov_type.strip().lower() in ("nonrobust", "iid")):
        vcov_type = "CRV1"
    if genuine and prov_run_id:
        if len(_STATSPAI_PROVENANCE_META) >= 256:
            _STATSPAI_PROVENANCE_META.pop(next(iter(_STATSPAI_PROVENANCE_META)))
        _STATSPAI_PROVENANCE_META[prov_run_id] = {"dependent": dependent, "cluster": unit_cname}

    violations_list: list[Any] = []
    viol_fn = getattr(r, "violations", None)
    if callable(viol_fn):
        try:
            raw_v = viol_fn()
            if isinstance(raw_v, (list, tuple)):
                violations_list = [
                    _sanitize_json_value(item, f"extra.statspai.violations[{i}]", strip_forged=True)
                    for i, item in enumerate(list(raw_v)[:20])
                ]
        except Exception:
            violations_list = []

    estimand_str = _first_str(getattr(r, "estimand", None))
    model_class = (
        "BaconDecompositionResult"
        if bacon_parsed is not None
        else (_first_str(info.get("estimator_label"), info.get("model_type")) or (type(r).__name__.lstrip("_") or type(r).__name__))
    )
    if bacon_parsed is not None:
        spec = "bacon_decomposition"
    fm_panel, fm_key_stats = _extract_fama_macbeth_extras(r, info, dinfo, nobs)
    key_stats = _extract_statspai_key_stats(r, info)
    priority_stats = bacon_stats or fm_key_stats
    if priority_stats:
        seen_ks = {item["label"] for item in priority_stats}
        key_stats = [*priority_stats, *(item for item in key_stats if item["label"] not in seen_ks)]
    extra_block: dict[str, Any] = {
        "statspai": {
            "method": spec if genuine else None,
            "function": call_fn if genuine else None,
            "estimand": estimand_str if genuine else None,
            "violations": violations_list,
        }
    }
    if not genuine:
        extra_block["extraction_source"] = "unverified_custom"
    if extra_bacon is not None:
        extra_block["bacon_decomposition"] = extra_bacon
    if key_stats:
        extra_block["key_stats"] = key_stats
    inferred_fe: list[str] = []
    eff_kind = (_first_str(getattr(r, "effects", None), info.get("effects")) or "").lower()
    if eff_kind and isinstance(call_kwargs, dict):
        ent_col, time_col = _first_str(call_kwargs.get("entity"), call_kwargs.get("id")), _first_str(call_kwargs.get("time"), call_kwargs.get("t"))
        if eff_kind in ("fe", "entity", "individual", "twoways", "twoway") and ent_col:
            inferred_fe.append(ent_col)
        if eff_kind in ("time", "twoways", "twoway") and time_col:
            inferred_fe.append(time_col)
    panel_entities = next(
        (v for src in (info, dinfo) for k in ("n_entities", "n_units") if (v := _safe_count(src.get(k))) and (nobs is None or v <= nobs)),
        next((v for k in ("n_entities", "n_units") if (v := _safe_count(getattr(r, k, None))) and (nobs is None or v <= nobs)), None),
    )
    if panel_entities is None and bacon_n_units is not None and (nobs is None or bacon_n_units <= nobs):
        panel_entities = bacon_n_units
    panel_block: dict[str, int] | None = dict(fm_panel) if fm_panel else None
    if panel_entities is not None:
        if panel_block is None:
            panel_block = {"entities": panel_entities}
        elif "entities" not in panel_block:
            panel_block["entities"] = panel_entities
    rec: dict[str, Any] = {
        "library": "statspai" if genuine else "unverified_custom",
        "library_version": (_version("StatsPAI") or _version("statspai")) if genuine else None,
        "model_class": model_class, "spec": spec, "dependent": dependent,
        **({"method": "bacon_decomposition", "inference_mode": "deterministic"} if bacon_parsed is not None else {}),
        "coefficients": {"names": names, "estimate": est, "std_error": se_list, "t": t_vals, "p": p_vals, "ci_low": ci_lo, "ci_high": ci_hi},
        "vcov": {"names": names, "matrix": vcov_mat, "type": vcov_type, "detail": None},
        "nobs": nobs, "df": df_map, "fixed_effects": inferred_fe, "clusters": clusters,
        "r2": _num(getattr(r, "r2", getattr(r, "rsquared", None))),
        "r2_within": _num(getattr(r, "r2_within", None)),
        **({"panel": panel_block} if panel_block is not None else {}),
        **({"estimand": estimand_str} if estimand_str is not None else {}),
        "extra": extra_block,
    }
    return rec, dinfo.get("sample_index")


def _from_statspai_dataframe(df: Any, data: Any) -> tuple[dict, Any]:
    cols = set(getattr(df, "columns", ()))
    if not cols or len(df) == 0:
        raise EngineError("UNSUPPORTED_RESULT", "空的 DataFrame 不能作为统计结果保存。", field="model")

    extracted = _extract_statspai_table(df)
    spec = "manual_dataframe"
    if extracted is None:
        m_col = next((c for c in ("M", "m") if c in cols), None)
        lo_col = next((c for c in ("lb", "ci_lower", "conf_low", "ci_low") if c in cols), None)
        hi_col = next((c for c in ("ub", "ci_upper", "conf_high", "ci_high") if c in cols), None)
        if m_col is None or lo_col is None or hi_col is None:
            raise EngineError("UNSUPPORTED_RESULT", "普通 DataFrame 缺少合法的统计估计列（term/estimate 或 M/lb/ub）。", field="model")
        ci_lo = _list(df[lo_col])
        ci_hi = _list(df[hi_col])
        if not ci_lo or any(lo is None or hi is None or lo > hi for lo, hi in zip(ci_lo, ci_hi)):
            raise EngineError("UNSUPPORTED_RESULT", "边界表 DataFrame 缺少有限置信区间上下界。", field="model")
        names = [f"{m_col}={m}" for m in df[m_col]]
        est = [(lo + hi) / 2.0 for lo, hi in zip(ci_lo, ci_hi)]
        k = len(names)
        extracted = (names, est, [None] * k, [None] * k, [None] * k, ci_lo, ci_hi)
        spec = "honest_did"

    names, est, se_list, t_vals, p_vals, ci_lo, ci_hi = extracted
    if not names or all(v is None for v in est):
        raise EngineError("UNSUPPORTED_RESULT", "DataFrame 不包含有限数值估计指标。", field="model")
    k = len(names)
    vcov_mat = [[(se_list[i] ** 2 if i == j and se_list[i] is not None else None) for j in range(k)] for i in range(k)]
    nobs = _safe_count(len(data)) if data is not None and hasattr(data, "__len__") else None
    rec: dict[str, Any] = {
        "library": "manual_dataframe",
        "library_version": None,
        "model_class": "DataFrame",
        "spec": spec,
        "dependent": None,
        "coefficients": {"names": names, "estimate": est, "std_error": se_list, "t": t_vals, "p": p_vals, "ci_low": ci_lo, "ci_high": ci_hi},
        "vcov": {"names": names, "matrix": vcov_mat, "type": None, "detail": None},
        "nobs": nobs, "df": {"k": k}, "fixed_effects": [],
        "clusters": {"variables": [], "counts": {}, "note": "非聚类标准误"},
        "r2": None, "r2_within": None,
        "extra": {"extraction_source": "manual_dataframe", "source_kind": "dataframe", "method": spec},
    }
    return rec, None


def _from_statspai_dict(raw: dict[str, Any], data: Any) -> tuple[dict, Any]:
    if not raw:
        raise EngineError("UNSUPPORTED_RESULT", "空字典不能作为统计结果保存。", field="model")
    cleaned = {k: v for k, v in raw.items() if isinstance(k, str) and k not in _FORGED_CREDIBILITY_KEYS}

    def _finite(val: Any) -> float | None:
        if isinstance(val, bool):
            return None
        return _num(val)

    has_wcb = _finite(cleaned.get("t_stat")) is not None and (
        _finite(cleaned.get("p_boot")) is not None or _finite(cleaned.get("p_value")) is not None
    )
    est_key = next(
        (k for k in ("beta_hat", "beta", "estimate", "att", "ate", "observed") if _finite(cleaned.get(k)) is not None),
        None,
    )
    if not has_wcb and est_key is None:
        raise EngineError("UNSUPPORTED_RESULT", "字典缺少合法的数值估计指标。", field="model")

    if est_key is not None:
        term_name = est_key
        est_val = _finite(cleaned[est_key])
    else:
        term_name = "t_stat"
        est_val = _finite(cleaned["t_stat"])

    se_val = next((_finite(cleaned.get(k)) for k in ("se_cluster", "se", "std_error") if _finite(cleaned.get(k)) is not None), None)
    t_val = _finite(cleaned.get("t_stat")) if _finite(cleaned.get("t_stat")) is not None else _finite(cleaned.get("t"))
    p_val = next((_finite(cleaned.get(k)) for k in ("p_boot", "p_value", "pvalue", "p_cluster", "p") if _finite(cleaned.get(k)) is not None), None)

    ci_lo_v: float | None = None
    ci_hi_v: float | None = None
    for ck in ("ci_boot", "ci", "identified_set"):
        cv = cleaned.get(ck)
        if isinstance(cv, (list, tuple)) and len(cv) == 2:
            lo, hi = _finite(cv[0]), _finite(cv[1])
            if lo is not None and hi is not None:
                ci_lo_v, ci_hi_v = (lo, hi) if lo <= hi else (hi, lo)
                break

    nobs = _safe_count(cleaned.get("n_obs", cleaned.get("nobs")))
    if nobs is None and isinstance(cleaned.get("inputs"), dict):
        nobs = _safe_count(cleaned["inputs"].get("n"))
    if nobs is None and data is not None and hasattr(data, "__len__"):
        try:
            nobs = _safe_count(len(data))
        except Exception:
            nobs = None

    n_clust = _safe_count(cleaned.get("n_clusters"))
    if n_clust is not None and n_clust > 0 and (nobs is None or n_clust <= nobs):
        clusters = {"variables": ["(clusters)"], "counts": {"(clusters)": n_clust}, "note": "聚类标准误（来自调用方字典结果）。"}
    else:
        clusters = {"variables": [], "counts": {}, "note": "非聚类标准误"}

    spec = "wild_cluster_bootstrap" if has_wcb else "manual_dict"
    dep_raw = cleaned.get("dependent") or cleaned.get("outcome") or cleaned.get("y")
    dependent = str(dep_raw).strip() if isinstance(dep_raw, str) and dep_raw.strip() else None
    vcov_mat = [[se_val ** 2 if se_val is not None else None]]
    rec: dict[str, Any] = {
        "library": "manual_dict",
        "library_version": None,
        "model_class": "dict",
        "spec": spec,
        "dependent": dependent,
        "coefficients": {"names": [term_name], "estimate": [est_val], "std_error": [se_val], "t": [t_val], "p": [p_val], "ci_low": [ci_lo_v], "ci_high": [ci_hi_v]},
        "vcov": {"names": [term_name], "matrix": vcov_mat, "type": str(cleaned.get("weight_type")) if cleaned.get("weight_type") else None, "detail": None},
        "nobs": nobs, "df": {"k": 1}, "fixed_effects": [], "clusters": clusters,
        "r2": None, "r2_within": None,
        "extra": {"extraction_source": "manual_dict", "source_kind": "dict", "method": spec},
    }
    return rec, None


def _write_result_files(rec: dict[str, Any], path: str | os.PathLike[str], *, csv_table: bool) -> None:
    from .plot_spec_infer import maybe_attach_event_study_plot_spec

    maybe_attach_event_study_plot_spec(rec)
    validate_result_record(rec)
    try:
        raw = (json.dumps(rec, ensure_ascii=False, indent=2, allow_nan=False, sort_keys=True) + "\n").encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError, RecursionError) as error:
        raise EngineError("INVALID_RESULT_FILE", "结果不能序列化为有限UTF-8 JSON。", field="json") from error
    if len(raw) > DEFAULT_MAX_BYTES:
        raise EngineError("INVALID_RESULT_FILE", "结果文件超过默认UTF-8字节上限。", field="path")
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_bytes(raw)
    os.replace(tmp, out)
    if csv_table:
        c = rec["coefficients"]
        with open(out.with_suffix(".csv"), "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["term", "estimate", "std_error", "t", "p", "ci_low", "ci_high"])
            for i, n in enumerate(c["names"]):
                w.writerow([n] + [("" if c[k][i] is None else repr(c[k][i])) for k in ("estimate", "std_error", "t", "p", "ci_low", "ci_high")])


def save_result(
    model: Any,
    path: str | os.PathLike[str],
    *,
    data: Any = None,
    cluster: Any = None,
    label: str | None = None,
    csv_table: bool = True,
    dependent: str | None = None,
    estimand: str | None = None,
    fixed_effects: Sequence[str] | None = None,
) -> dict[str, Any]:
    """把一个已拟合的模型结果完整保存到 JSON（并可同时保存系数表 CSV），返回保存的记录。

    data：估计时使用的同一份 DataFrame（用于生成旧样本掩码，不认证源行）。
    cluster：保留兼容签名；不再用它填充linearmodels的实际拟合分组事实。"""
    cls = type(model)
    module = cls.__module__
    if cls.__name__ == "EconometricResult" and (module == "killstata_econometrics_engine" or module.startswith("killstata_econometrics_engine.")):
        from .sdk_types import EconometricResult
        if cls is not EconometricResult:
            raise EngineError("UNSUPPORTED_RESULT", f"不支持伪造的结果对象：{module}.{cls.__name__}。", field="model")
        kwargs = model.to_structured_kwargs()
        if kwargs.get("dependent") is None and isinstance(dependent, str) and dependent.strip():
            kwargs["dependent"] = dependent.strip()
        if kwargs.get("estimand") in (None, "") and isinstance(estimand, str) and estimand.strip():
            kwargs["estimand"] = estimand.strip()
        if not kwargs.get("fixed_effects") and fixed_effects is not None and not isinstance(fixed_effects, (str, bytes)):
            clean_fe = list(dict.fromkeys(s.strip() for s in fixed_effects if isinstance(s, str) and s.strip()))
            if clean_fe:
                kwargs["fixed_effects"] = clean_fe
        if data is not None:
            mask = kwargs.get("sample_mask")
            if mask is None or len(mask) != len(data):
                kwargs["sample_mask"] = None
        return save_structured_result(path=path, label=label, csv_table=csv_table, **kwargs)
    _LIB_DISPATCH = (
        ("pyfixest", _from_pyfixest), ("linearmodels", _from_linearmodels), ("statsmodels", _from_statsmodels),
        ("rdrobust", _from_rdrobust), ("arch", _from_arch), ("lifelines", _from_lifelines),
        ("doubleml", _from_doubleml), ("spreg", _from_spreg),
    )
    matched_lib: str | None = None
    for pkg_name, extractor in _LIB_DISPATCH:
        if module == pkg_name or module.startswith(pkg_name + "."):
            if not _is_genuine_library_class(cls, pkg_name):
                raise EngineError("UNSUPPORTED_RESULT", f"拒绝非真实第三方库结果对象：{module}.{cls.__name__}（自定义估计量请使用 save_structured_result）。", field="model")
            rec, used = extractor(model, data, cluster)
            matched_lib = pkg_name
            break
    if matched_lib is None:
        if module == "statspai" or module.startswith("statspai."):
            rec, used = _from_statspai(model, data, cluster, genuine=_is_genuine_library_class(cls, "statspai"))
            matched_lib = "statspai"
        elif (pd_mod := sys.modules.get("pandas")) is not None and cls is getattr(pd_mod, "DataFrame", None):
            rec, used = _from_statspai_dataframe(model, data)
        elif isinstance(model, dict):
            rec, used = _from_statspai_dict(model, data)
        else:
            raise EngineError("UNSUPPORTED_RESULT", f"不支持的结果对象：{module}.{cls.__name__}。支持 pyfixest、linearmodels、statsmodels、rdrobust、statspai（其余估计量请用 save_structured_result）。", field="model")
    dep_caller_override = False
    dep_arg = dependent.strip() if isinstance(dependent, str) and dependent.strip() else None
    if dep_arg is not None:
        if rec.get("dependent") is None:
            rec["dependent"] = dep_arg
        elif rec.get("dependent") == f"{dep_arg}_hat":
            rec["dependent"] = dep_arg
            dep_caller_override = True
    if rec.get("estimand") is None and isinstance(estimand, str) and estimand.strip():
        est_clean = estimand.strip()
        rec["estimand"] = est_clean
        extra_sp = rec.get("extra", {}).get("statspai") if rec.get("library") == "statspai" and isinstance(rec.get("extra"), dict) else None
        if isinstance(extra_sp, dict) and extra_sp.get("estimand") is None:
            extra_sp["estimand"] = est_clean
    fe_caller_declared = False
    if not rec.get("fixed_effects") and fixed_effects is not None and not isinstance(fixed_effects, (str, bytes)):
        clean_fe = list(dict.fromkeys(s.strip() for s in fixed_effects if isinstance(s, str) and s.strip()))
        if clean_fe:
            rec["fixed_effects"] = clean_fe
            fe_caller_declared = True
    default_why = "rdrobust 结果对象未保留入样行索引" if module.startswith("rdrobust") else "结果对象没有提供进入样本的行标识"
    flags, why = _mask(data, used) if used is not None else (None, default_why)
    n_used = len(used) if used is not None else None
    cluster_caller_declared = False
    existing_cvars = (rec.get("clusters") or {}).get("variables") or []
    can_fill_cluster = not existing_cvars or all(v in ("(clusters)", "(units)") for v in existing_cvars)
    if module.startswith("statspai") and can_fill_cluster and cluster is not None:
        raw_cnames: list[str] = []
        if isinstance(cluster, str):
            raw_cnames = [cluster]
        elif isinstance(cluster, Sequence) and not isinstance(cluster, (bytes, bytearray)):
            raw_cnames = [c for c in cluster if isinstance(c, str)]
        clean_cnames = list(dict.fromkeys(s.strip() for s in raw_cnames if s.strip()))
        if clean_cnames:
            counts: dict[str, int] = {}
            rec_nobs = rec.get("nobs")
            if data is not None and hasattr(data, "__contains__"):
                masked_idx = [i for i, keep in enumerate(flags) if keep] if flags is not None else None
                for cname in clean_cnames:
                    if cname in data:
                        col_vals = (
                            data[cname].iloc[masked_idx] if (masked_idx is not None and hasattr(data[cname], "iloc"))
                            else ([v for v, keep in zip(data[cname], flags) if keep] if flags is not None else data[cname])
                        )
                        n_cl = _n_unique(col_vals)
                        if n_cl is not None and n_cl > 0 and (rec_nobs is None or n_cl <= rec_nobs):
                            counts[cname] = n_cl
            rec["clusters"] = {
                "variables": clean_cnames,
                "counts": counts,
                "note": "聚类变量由调用方通过 save_result(..., cluster=...) 声明。",
            }
            cluster_caller_declared = True
    omit_mask = flags is not None and len(flags) > 100_000
    omit_idx = used is not None and flags is None and len(used) > 10_000
    rec["sample"] = {
        "nobs": rec["nobs"], "used_rows": n_used, "mask": None if omit_mask else flags,
        "mask_note": f"样本量较大（{len(flags)} 行），已省略逐行掩码以控制结果元数据体积。" if omit_mask else (f"样本量较大（{len(used)} 行），已省略逐行标识以控制结果元数据体积。" if omit_idx else why),
        "index": [_label(v) for v in used] if used is not None and flags is None and not omit_idx else None,
    }
    rec["schema_version"] = SCHEMA_VERSION
    rec["label"] = label
    rec["environment"] = {"python": ".".join(map(str, sys.version_info[:3])), "numpy": _version("numpy"), "pandas": _version("pandas"), "scipy": _version("scipy")}
    _add_v2_fields(model, rec)
    if dep_caller_override:
        rec["evidence"]["/dependent"] = {
            "source": "caller_declared",
            "reason": "调用方显式声明原始因变量名称，消除二阶段 _hat 后缀冲突。",
        }
    if fe_caller_declared:
        rec["evidence"]["/fixed_effects"] = {
            "source": "caller_declared",
            "reason": "调用方通过 save_result(..., fixed_effects=...) 声明的固定效应标签，不认证模型内部实际吸收。",
        }
    if cluster_caller_declared:
        caller_ev = {
            "source": "caller_declared",
            "reason": "调用方通过 save_result(..., cluster=...) 声明的聚类变量，不认证模型内部实际协方差计算。",
        }
        rec["evidence"]["/clusters"] = caller_ev
        rec["evidence"]["/clusters/variables"] = dict(caller_ev)
        for cname in (rec.get("clusters") or {}).get("counts", {}):
            rec["evidence"][_key("/clusters/counts", cname)] = dict(caller_ev)
    _write_result_files(rec, path, csv_table=csv_table)
    return rec


def _validate_path_arg(value: Any) -> str:
    if isinstance(value, (bool, bytes, int, float)):
        raise EngineError("INVALID_ARGUMENT", "path 必须是有效路径字符串或 Path。", field="path")
    try:
        raw = os.fspath(value)
    except TypeError as error:
        raise EngineError("INVALID_ARGUMENT", "path 必须是有效路径字符串或 Path。", field="path") from error
    if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
        raise EngineError("INVALID_ARGUMENT", "path 不能为空或包含空字符。", field="path")
    return raw


def _to_seq(value: Any, field: str) -> list[Any]:
    if value is None or isinstance(value, (str, bytes, dict, bool, int, float)):
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是数组或序列。", field=field)
    if hasattr(value, "tolist"):
        converted = value.tolist()
        if not isinstance(converted, list):
            raise EngineError("INVALID_ARGUMENT", f"{field} 必须是一维序列。", field=field)
        return converted
    if isinstance(value, Sequence):
        return list(value)
    raise EngineError("INVALID_ARGUMENT", f"{field} 必须是数组或序列。", field=field)


def _real_float(value: Any, field: str) -> float:
    if isinstance(value, bool):
        raise EngineError("INVALID_RESULT_FILE", f"{field} 不能是布尔值。", field=field)
    if hasattr(value, "item") and not isinstance(value, (str, bytes)):
        value = value.item()
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise EngineError("INVALID_RESULT_FILE", f"{field} 必须是有限实数。", field=field)
    num = float(value)
    if not math.isfinite(num):
        raise EngineError("INVALID_RESULT_FILE", f"{field} 不能为 NaN 或 Infinity。", field=field)
    return num


def _strict_int(value: Any, field: str) -> int:
    if isinstance(value, bool):
        raise EngineError("INVALID_RESULT_FILE", f"{field} 不能是布尔值。", field=field)
    if hasattr(value, "item") and not isinstance(value, (str, bytes)):
        value = value.item()
    if type(value) is not int:
        raise EngineError("INVALID_RESULT_FILE", f"{field} 必须是整数。", field=field)
    if not 1 <= value <= 2**53 - 1:
        raise EngineError("INVALID_RESULT_FILE", f"{field} 必须是正安全整数。", field=field)
    return value


def _strict_bool(value: Any, field: str) -> bool:
    if hasattr(value, "item") and type(value).__name__ == "bool_":
        value = value.item()
    if type(value) is not bool:
        raise EngineError("INVALID_RESULT_FILE", f"{field} 必须是布尔值。", field=field)
    return value


def _nonempty_text(value: Any, field: str, *, nullable: bool = False) -> str | None:
    if value is None and nullable:
        return None
    if not isinstance(value, str) or not value.strip() or "\x00" in value:
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是非空字符串。", field=field)
    if any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in value):
        raise EngineError("INVALID_ARGUMENT", f"{field} 不能包含控制字符。", field=field)
    return value


def _sanitize_json_value(value: Any, field: str, *, strip_forged: bool = False) -> Any:
    if value is None or type(value) is bool or type(value) is str:
        if isinstance(value, str) and "\x00" in value:
            raise EngineError("INVALID_ARGUMENT", f"{field} 不能包含空字符。", field=field)
        return value
    if hasattr(value, "item") and not isinstance(value, (dict, list, tuple)):
        value = value.item()
        return _sanitize_json_value(value, field, strip_forged=False)
    if hasattr(value, "tolist") and not isinstance(value, (dict, list, tuple)):
        return _sanitize_json_value(value.tolist(), field, strip_forged=False)
    if type(value) in (int, float):
        if type(value) is float and not math.isfinite(value):
            raise EngineError("INVALID_RESULT_FILE", f"{field} 不能包含 NaN 或 Infinity。", field=field)
        return value
    if isinstance(value, (list, tuple)):
        return [_sanitize_json_value(item, f"{field}[{i}]") for i, item in enumerate(value)]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            if not isinstance(k, str) or "\x00" in k:
                raise EngineError("INVALID_ARGUMENT", f"{field} 键必须是有效字符串。", field=field)
            if strip_forged and k in _FORGED_CREDIBILITY_KEYS:
                continue
            out[k] = _sanitize_json_value(v, f"{field}.{k}")
        return out
    raise EngineError("INVALID_ARGUMENT", f"{field} 包含不支持的非 JSON 类型：{type(value).__name__}。", field=field)


def save_structured_result(
    path: str | os.PathLike[str],
    *,
    terms: Sequence[str],
    estimates: Sequence[float],
    std_errors: Sequence[float | None] | None = None,
    ci_lower: Sequence[float | None] | None = None,
    ci_upper: Sequence[float | None] | None = None,
    ci_low: Sequence[float | None] | None = None,
    ci_high: Sequence[float | None] | None = None,
    p_values: Sequence[float | None] | None = None,
    t_stats: Sequence[float | None] | None = None,
    nobs: int,
    sample_mask: Any = None,
    converged: bool = True,
    library: str,
    library_version: str | None = None,
    method: str,
    estimand: str | None = None,
    dependent: str | None = None,
    label: str | None = None,
    spec: str | None = None,
    model_class: str | None = None,
    fixed_effects: Sequence[str] | None = None,
    clusters: dict[str, Any] | None = None,
    vcov_type: str | None = None,
    vcov_matrix: Any = None,
    df: dict[str, float | int | None] | None = None,
    r2: float | None = None,
    r2_within: float | None = None,
    panel: Mapping[str, Any] | None = None,
    inference_mode: Literal["inferential", "deterministic"] = "inferential",
    extra: dict[str, Any] | None = None,
    csv_table: bool = True,
) -> dict[str, Any]:
    """通用结构化结果持久化接口（schema_version=2），执行严格 fail-closed 数值健全性校验。"""
    _validate_path_arg(path)
    if not isinstance(inference_mode, str) or inference_mode not in ("inferential", "deterministic"):
        raise EngineError("INVALID_ARGUMENT", "inference_mode 必须是 'inferential' 或 'deterministic'。", field="inference_mode")
    clean_method = _nonempty_text(method, "method")
    clean_model_class = _nonempty_text(model_class, "model_class", nullable=True)
    if inference_mode == "deterministic" and not is_deterministic_method(clean_model_class, clean_method):
        raise EngineError(
            "INVALID_RESULT_FILE",
            "inference_mode='deterministic' 仅允许用于指数/权重/熵权/主成分/DEA/SBM/分解等确定性非抽样方法，常规统计估计必须提供 std_error > 0 或置信区间。",
            field="inference_mode",
        )

    raw_terms = _to_seq(terms, "terms")
    if not raw_terms:
        raise EngineError("INVALID_RESULT_FILE", "terms 不能为空。", field="terms")
    clean_terms: list[str] = []
    for i, item in enumerate(raw_terms):
        t_name = _nonempty_text(item, f"terms[{i}]")
        assert t_name is not None
        clean_terms.append(t_name)
    if len(set(clean_terms)) != len(clean_terms):
        raise EngineError("INVALID_RESULT_FILE", "terms 不能重复。", field="terms")
    k = len(clean_terms)

    raw_est = _to_seq(estimates, "estimates")
    if len(raw_est) != k:
        raise EngineError("INVALID_RESULT_FILE", "estimates 长度必须与 terms 一致。", field="estimates")
    clean_est = [_real_float(v, f"estimates[{i}]") for i, v in enumerate(raw_est)]

    if ci_lower is not None and ci_low is not None:
        raise EngineError("INVALID_ARGUMENT", "不能同时传入 ci_lower 与 ci_low。", field="ci_lower")
    if ci_upper is not None and ci_high is not None:
        raise EngineError("INVALID_ARGUMENT", "不能同时传入 ci_upper 与 ci_high。", field="ci_upper")
    ci_lo_in = ci_lower if ci_lower is not None else ci_low
    ci_hi_in = ci_upper if ci_upper is not None else ci_high
    if (ci_lo_in is None) != (ci_hi_in is None):
        raise EngineError("INVALID_ARGUMENT", "ci_lower 与 ci_upper 必须成对传入。", field="ci_lower")

    if std_errors is not None:
        raw_se = _to_seq(std_errors, "std_errors")
        if len(raw_se) != k:
            raise EngineError("INVALID_RESULT_FILE", "std_errors 长度必须与 terms 一致。", field="std_errors")
        clean_se: list[float | None] = []
        for i, v in enumerate(raw_se):
            if v is None:
                clean_se.append(None)
            else:
                se_f = _real_float(v, f"std_errors[{i}]")
                if se_f < 0.0:
                    raise EngineError("INVALID_RESULT_FILE", f"std_errors[{i}] 必须严格大于 0。", field="std_errors")
                clean_se.append(se_f)
    else:
        clean_se = [None] * k

    clean_lo: list[float | None] = [None] * k
    clean_hi: list[float | None] = [None] * k
    if ci_lo_in is not None and ci_hi_in is not None:
        raw_lo, raw_hi = _to_seq(ci_lo_in, "ci_lower"), _to_seq(ci_hi_in, "ci_upper")
        if len(raw_lo) != k or len(raw_hi) != k:
            raise EngineError("INVALID_RESULT_FILE", "置信区间长度必须与 terms 一致。", field="ci_lower")
        for i, (lv, hv) in enumerate(zip(raw_lo, raw_hi)):
            if lv is None and hv is None:
                continue
            if lv is None or hv is None:
                raise EngineError("INVALID_RESULT_FILE", f"第 {i} 项置信区间上下界必须成对提供。", field="ci_lower")
            lo_f, hi_f = _real_float(lv, f"ci_lower[{i}]"), _real_float(hv, f"ci_upper[{i}]")
            if not (lo_f <= clean_est[i] <= hi_f):
                raise EngineError("INVALID_RESULT_FILE", f"第 {i} 项置信区间 [{lo_f}, {hi_f}] 未包含点估计 {clean_est[i]}。", field="ci_lower")
            clean_lo[i], clean_hi[i] = lo_f, hi_f

    has_positive_se = any(s is not None and s > 0.0 for s in clean_se)
    for i in range(k):
        if clean_se[i] == 0.0:
            is_ref = (
                clean_est[i] == 0.0 and has_positive_se
                and (clean_lo[i] is None or clean_lo[i] == 0.0) and (clean_hi[i] is None or clean_hi[i] == 0.0)
            )
            if not is_ref:
                raise EngineError("INVALID_RESULT_FILE", f"std_errors[{i}] 必须严格大于 0。", field="std_errors")
        if clean_se[i] is None and inference_mode != "deterministic" and not (clean_lo[i] is not None and clean_hi[i] is not None):
            raise EngineError("INVALID_RESULT_FILE", f"第 {i} 项必须至少提供有效的 std_error > 0 或置信区间。", field="std_errors")

    clean_p: list[float | None] = [None] * k
    if p_values is not None:
        raw_p = _to_seq(p_values, "p_values")
        if len(raw_p) != k:
            raise EngineError("INVALID_RESULT_FILE", "p_values 长度必须与 terms 一致。", field="p_values")
        for i, v in enumerate(raw_p):
            if v is not None:
                pv = _real_float(v, f"p_values[{i}]")
                if not (0.0 <= pv <= 1.0):
                    raise EngineError("INVALID_RESULT_FILE", f"p_values[{i}]={pv} 超出 [0, 1] 范围。", field="p_values")
                clean_p[i] = pv

    clean_t: list[float | None] = [None] * k
    if t_stats is not None:
        raw_t = _to_seq(t_stats, "t_stats")
        if len(raw_t) != k:
            raise EngineError("INVALID_RESULT_FILE", "t_stats 长度必须与 terms 一致。", field="t_stats")
        clean_t = [None if v is None else _real_float(v, f"t_stats[{i}]") for i, v in enumerate(raw_t)]

    clean_nobs = _strict_int(nobs, "nobs")
    if sample_mask is not None:
        clean_mask: list[bool] | None = [_strict_bool(v, f"sample_mask[{i}]") for i, v in enumerate(_to_seq(sample_mask, "sample_mask"))]
        if len(clean_mask) < clean_nobs or sum(clean_mask) != clean_nobs:
            raise EngineError("INVALID_RESULT_FILE", f"sample_mask 有效行数({sum(clean_mask)})与 nobs({clean_nobs}) 不一致。", field="sample_mask")
        used_rows: int | None = clean_nobs
        mask_note: str | None = f"样本量较大（{len(clean_mask)} 行），已省略逐行掩码以控制结果元数据体积。" if len(clean_mask) > 100_000 else None
        if len(clean_mask) > 100_000:
            clean_mask = None
    else:
        clean_mask, used_rows, mask_note = None, None, "调用方未传入 sample_mask。"

    clean_converged = _strict_bool(converged, "converged")
    if clean_converged is not True:
        raise EngineError("INVALID_RESULT_FILE", "模型未收敛 (converged=False)，拒绝保存结果。", field="converged")

    clean_library = _nonempty_text(library, "library")
    if library_version is None or (isinstance(library_version, str) and not library_version.strip()):
        clean_lib_ver = None
    else:
        clean_lib_ver = _nonempty_text(library_version, "library_version")
    clean_estimand = _nonempty_text(estimand, "estimand", nullable=True)
    clean_dependent = _nonempty_text(dependent, "dependent", nullable=True)
    clean_label = _nonempty_text(label, "label", nullable=True)
    clean_spec = _nonempty_text(spec, "spec", nullable=True)
    clean_vcov_type = _nonempty_text(vcov_type, "vcov_type", nullable=True)

    sanitized_extra: dict[str, Any] | None = None
    if extra is not None:
        if not isinstance(extra, dict):
            raise EngineError("INVALID_ARGUMENT", "extra 必须是字典或 None。", field="extra")
        sanitized_extra = _sanitize_json_value(extra, "extra", strip_forged=True)
        if clean_dependent is None and isinstance(sanitized_extra.get("dependent"), str) and sanitized_extra["dependent"].strip():
            clean_dependent = _nonempty_text(sanitized_extra["dependent"].strip(), "dependent")
        if clean_label is None and isinstance(sanitized_extra.get("label"), str) and sanitized_extra["label"].strip():
            clean_label = _nonempty_text(sanitized_extra["label"].strip(), "label")

    if fixed_effects is not None:
        raw_fe = _to_seq(fixed_effects, "fixed_effects")
        clean_fe = [_nonempty_text(v, f"fixed_effects[{i}]") for i, v in enumerate(raw_fe)]
        if len(set(clean_fe)) != len(clean_fe):
            raise EngineError("INVALID_ARGUMENT", "fixed_effects 不能重复。", field="fixed_effects")
    else:
        clean_fe = []

    if clusters is not None:
        if not isinstance(clusters, dict):
            raise EngineError("INVALID_ARGUMENT", "clusters 必须是字典。", field="clusters")
        c_vars_raw = clusters.get("variables", [])
        c_vars = [_nonempty_text(v, "clusters.variables") for v in _to_seq(c_vars_raw, "clusters.variables")]
        if len(set(c_vars)) != len(c_vars):
            raise EngineError("INVALID_ARGUMENT", "clusters.variables 不能重复。", field="clusters")
        c_counts_raw = clusters.get("counts", {})
        if not isinstance(c_counts_raw, dict):
            raise EngineError("INVALID_ARGUMENT", "clusters.counts 必须是字典。", field="clusters")
        c_counts: dict[str, int | None] = {}
        for ck, cv in c_counts_raw.items():
            ck_clean = _nonempty_text(ck, "clusters.counts")
            assert ck_clean is not None
            if ck_clean not in c_vars:
                raise EngineError("INVALID_ARGUMENT", f"聚类计数 {ck_clean} 未在 variables 中声明。", field="clusters")
            c_counts[ck_clean] = None if cv is None else _strict_int(cv, f"clusters.counts.{ck_clean}")
        c_note = _nonempty_text(clusters.get("note"), "clusters.note", nullable=True)
        clean_clusters = {"variables": c_vars, "counts": c_counts, "note": c_note}
    else:
        clean_clusters = {"variables": [], "counts": {}, "note": "非聚类标准误"}

    if vcov_matrix is not None:
        raw_vm = _to_seq(vcov_matrix, "vcov_matrix")
        if len(raw_vm) != k:
            raise EngineError("INVALID_RESULT_FILE", "vcov_matrix 行数必须与 terms 一致。", field="vcov_matrix")
        clean_vm: list[list[float | None]] = []
        for i, row in enumerate(raw_vm):
            row_seq = _to_seq(row, f"vcov_matrix[{i}]")
            if len(row_seq) != k:
                raise EngineError("INVALID_RESULT_FILE", "vcov_matrix 必须是方阵。", field="vcov_matrix")
            clean_vm.append([None if v is None else _real_float(v, f"vcov_matrix[{i}][{j}]") for j, v in enumerate(row_seq)])
    else:
        clean_vm = [
            [(clean_se[i] ** 2 if i == j and clean_se[i] is not None else None) for j in range(k)]
            for i in range(k)
        ]

    clean_df: dict[str, float | int | None] = {}
    if df is not None:
        if not isinstance(df, dict):
            raise EngineError("INVALID_ARGUMENT", "df 必须是字典。", field="df")
        for dk, dv in df.items():
            dk_clean = _nonempty_text(dk, "df")
            assert dk_clean is not None
            if dv is None:
                clean_df[dk_clean] = None
            elif dk_clean == "k":
                clean_df[dk_clean] = _strict_int(dv, "df.k")
            else:
                clean_df[dk_clean] = _real_float(dv, f"df.{dk_clean}")

    clean_r2 = None if r2 is None else _real_float(r2, "r2")
    clean_r2_within = None if r2_within is None else _real_float(r2_within, "r2_within")
    clean_panel = _validate_structured_panel(panel, clean_nobs)

    inf_dist, inf_df = "unknown", None
    inf_lib_cfg: dict[str, Any] = {"method": clean_method, "estimand": clean_estimand, "structured": True}
    if inference_mode == "deterministic":
        inf_lib_cfg["inference_mode"] = "deterministic"
    else:
        lib_l = (clean_library or "").strip().lower()
        mc_l = (clean_model_class or "").strip().lower()
        meth_l = (clean_method or "").strip().lower()
        df_t_v, df_r_v = _positive_df(clean_df.get("t_dist")), _positive_df(clean_df.get("resid"))
        if lib_l == "statsmodels" and (mc_l == "ols" or meth_l == "ols"):
            cl_cnts = [v for v in clean_clusters["counts"].values() if isinstance(v, int) and v >= 2]
            inf_df = df_t_v or (float(min(cl_cnts) - 1) if clean_clusters["variables"] and cl_cnts else df_r_v)
            if inf_df is not None:
                sm_cov = "cluster" if clean_clusters["variables"] else ("nonrobust" if (clean_vcov_type or "").lower() in ("", "iid", "nonrobust") else clean_vcov_type)
                inf_dist = "t"
                inf_lib_cfg.update({"cov_type": sm_cov, "use_t": True})
        elif lib_l == "pyfixest" and (mc_l == "feols" or meth_l in ("fe", "feols", "ols")) and df_t_v is not None:
            vc_det = "CRV1" if clean_clusters["variables"] and (clean_vcov_type or "").lower() in ("", "crv1", "cluster", "clustered") else (clean_vcov_type or "iid")
            vc_kind = "CRV" if vc_det.upper().startswith("CRV") else ("iid" if vc_det.lower() == "iid" else "hetero")
            inf_dist, inf_df = "t", df_t_v
            inf_lib_cfg.update({"method": "feols", "is_iv": False, "has_weights": False, "vcov_type": vc_kind, "vcov_detail": vc_det,
                                "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}})
        elif lib_l == "rdrobust" or (lib_l == "pyfixest" and mc_l == "fepois"):
            inf_dist, inf_df = "normal", None
        elif lib_l == "linearmodels" and df_r_v is not None:
            inf_dist, inf_df = "t", df_r_v
        elif df_t_v is not None:
            inf_dist, inf_df = "t", df_t_v

    rec: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION, "structured": True, "inference_mode": inference_mode,
        "library": clean_library, "library_version": clean_lib_ver,
        "model_class": clean_model_class or clean_method, "method": clean_method, "estimand": clean_estimand, "converged": True,
        "spec": clean_spec, "dependent": clean_dependent, "label": clean_label,
        "coefficients": {"names": clean_terms, "estimate": clean_est, "std_error": clean_se, "t": clean_t, "p": clean_p, "ci_low": clean_lo, "ci_high": clean_hi},
        "vcov": {"names": clean_terms, "matrix": clean_vm, "type": clean_vcov_type, "detail": None},
        "nobs": clean_nobs, "df": clean_df, "fixed_effects": clean_fe, "clusters": clean_clusters,
        "sample": {"nobs": clean_nobs, "used_rows": used_rows, "mask": clean_mask, "mask_note": mask_note, "index": None},
        "r2": clean_r2, "r2_within": clean_r2_within,
        "environment": {"python": ".".join(map(str, sys.version_info[:3])), "numpy": _version("numpy"), "pandas": _version("pandas"), "scipy": _version("scipy")},
        "identity": {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None},
        "analysis_sample": {
            "count": clean_nobs, "identity_columns": [], "ordered_hash": None, "set_hash": None,
            "source_refs": [], "derivation_refs": [], "alignment": "unknown", "reason": "独立结构化结果声明，未建立受管行身份。",
        },
        "inference": {
            "distribution": inf_dist, "df": inf_df, "ci_level": 0.95 if any(x is not None for x in clean_lo) else None,
            "small_sample": None, "library_config": inf_lib_cfg,
        },
    }
    if clean_panel is not None:
        rec["panel"] = clean_panel
    if sanitized_extra is not None:
        rec["extra"] = sanitized_extra

    evidence: dict[str, dict[str, Any]] = {
        "": {"source": "caller_declared", "reason": "经 save_structured_result 传入并完成数值健全性校验；不代表后端已独立核验。"},
        "/identity": {"source": "unknown", "reason": "未提供受管执行、规格、输入或代码绑定，忽略模型自填身份属性。"},
        "/analysis_sample": {"source": "unknown", "reason": "未建立受管行身份。"},
        "/inference": {
            "source": "caller_declared",
            "reason": (
                "确定性非抽样指标/分解结果（inference_mode='deterministic'），无抽样推断分布。"
                if inference_mode == "deterministic"
                else ("调用方传入的推断统计量；分布与自由度按已知库口径记录。" if inf_dist != "unknown" else "调用方传入的推断统计量；分布自由度未自动推导。")
            ),
        },
    }

    def unknown_nulls(value: Any, pointer: str = "") -> None:
        if value is None:
            evidence[pointer] = {"source": "unknown", "reason": "调用方未提供该字段，不补造。"}
        elif isinstance(value, dict):
            for k_name, item in value.items():
                unknown_nulls(item, _key(pointer, k_name))
        elif isinstance(value, list):
            for idx, item in enumerate(value):
                unknown_nulls(item, _key(pointer, idx))

    unknown_nulls(rec)
    if inf_dist == "normal":
        evidence["/inference/df"] = {"source": "caller_declared", "reason": "normal 推断不使用 t 自由度，null 为已知不适用。"}
    rec["evidence"] = evidence
    _write_result_files(rec, path, csv_table=csv_table)
    return rec


def load_result(path: str | os.PathLike[str]) -> dict[str, Any]:
    from .result_schema import read_result_document

    return read_result_document(path).data


class _CallableSaveResultModule(types.ModuleType):
    def __call__(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        return getattr(self, "save_result")(*args, **kwargs)
if __name__ in sys.modules:
    sys.modules[__name__].__class__ = _CallableSaveResultModule
