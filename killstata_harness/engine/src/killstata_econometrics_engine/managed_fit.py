"""实验性固定PF拟合观测；不授managed/matched、来源认证或研究执行权限。"""

from __future__ import annotations

from importlib.metadata import version
from typing import Any

from .errors import EngineError
from .managed_lineage import fingerprint_lineage
from .research_identity import _canonical_json, _frame

__all__ = ["fit_managed_feols"]


def _require(condition: bool, field: str, message: str = "参数缺失、未知或不受支持。") -> None:
    if not condition:
        raise EngineError("INVALID_ARGUMENT", message, field=field)


def _object(value: Any, keys: str, field: str) -> dict:
    _require(type(value) is dict and set(value) == set(keys.split()), field)
    return value


def _name(value: Any, field: str, limit: int = 256) -> str:
    try:
        valid = type(value) is str and bool(value.strip()) and "\0" not in value and len(value.encode("utf-8")) <= limit
    except UnicodeEncodeError:
        valid = False
    _require(valid, field, "必须是完整非空UTF-8文本，不能截断或转换。")
    return value


def _names(value: Any, field: str, minimum: int = 0, maximum: int = 30) -> list:
    _require(type(value) is list and minimum <= len(value) <= maximum, field)
    names = [_name(item, field) for item in value]
    _require(len(set(names)) == len(names), field, "列名不能重复。")
    return names


def _specification(spec: Any) -> tuple[dict, dict]:
    s = _object(spec, "dependent explanatory controls sample fixedEffects clusterBy inference identification execution", "spec")
    roles = {"dependent": _name(s["dependent"], "spec.dependent")}
    for key, minimum, maximum in (("explanatory", 1, 10), ("controls", 0, 30), ("fixedEffects", 0, 10), ("clusterBy", 0, 2)):
        roles[key] = _names(s[key], "spec." + key, minimum, maximum)
    for key in ("sample", "inference", "identification"):
        _name(s[key], "spec." + key, 600)
    regressors = roles["explanatory"] + roles["controls"]
    _require(len(set(regressors + [roles["dependent"]])) == len(regressors) + 1, "spec.regressors")
    exec_obj = s["execution"]
    allowed_exec_keys = "version reads steps data model" + (" acknowledgeSampleLoss" if type(exec_obj) is dict and "acknowledgeSampleLoss" in exec_obj else "")
    plan = _object(exec_obj, allowed_exec_keys, "spec.execution")
    if "acknowledgeSampleLoss" in plan:
        _require(type(plan["acknowledgeSampleLoss"]) is bool, "spec.execution.acknowledgeSampleLoss")
    _require(type(plan["version"]) is int and plan["version"] == 1 and type(plan["reads"]) is list
             and bool(plan["reads"]) and type(plan["steps"]) is list, "spec.execution")
    _name(plan["data"], "spec.execution.data", 32)
    m = _object(plan["model"], "engine intercept weights vcov ssc fixef_rm collin_tol", "spec.execution.model")
    _require(m["engine"] == "pyfixest.feols@0.60.0" and type(m["intercept"]) is bool, "spec.execution.model")
    _require(type(m["vcov"]) is str and m["vcov"] in ("iid", "hetero", "HC1", "HC2", "HC3", "CRV1", "CRV3"), "spec.execution.model.vcov")
    _require(m["vcov"].startswith("CRV") == bool(roles["clusterBy"]), "spec.clusterBy")
    _require(not (roles["fixedEffects"] and m["vcov"] in ("HC2", "HC3")), "spec.execution.model.vcov", "PF0.60.0不支持带FE的HC2/HC3。")
    ssc = _object(m["ssc"], "k_adj k_fixef G_adj G_df", "spec.execution.model.ssc")
    _require(type(ssc["k_adj"]) is bool and type(ssc["G_adj"]) is bool
             and ssc["k_fixef"] in ("none", "full", "nonnested") and ssc["G_df"] in ("min", "conventional"), "spec.execution.model.ssc")
    _require(m["fixef_rm"] in ("singleton", "none") and type(m["collin_tol"]) in (int, float)
             and 0 < m["collin_tol"] < 1, "spec.execution.model")
    weights = m["weights"]
    if weights is not None:
        _object(weights, "column type", "spec.execution.model.weights")
        _name(weights["column"], "spec.execution.model.weights.column")
        _require(weights["type"] in ("aweights", "fweights"), "spec.execution.model.weights.type")
    return roles, {**m, "ssc": ssc.copy(), "weights": None if weights is None else weights.copy()}


def fit_managed_feols(data: Any, *, spec: dict, components: list | tuple) -> tuple[Any, dict]:
    """只拟合一次原生Feols，返回本次fit时JSON观测；之后对象仍可变。

    expected与actual是同库规则的机械交叉核对，不是独立科学校验。
    分类回归项、交互或自由公式须另定规格，本入口不隐式展开。
    """
    import numpy as np
    import pandas as pd

    _require(type(data) is pd.DataFrame, "data", "data必须是普通pandas DataFrame。")
    _frame(data, "data")
    roles, model = _specification(spec)
    input_summary = fingerprint_lineage(data, components=components)
    source_columns = [entry["column"] for entry in input_summary["components"]]
    regressors = roles["explanatory"] + roles["controls"]
    weights = model["weights"]
    referenced = [roles["dependent"], *regressors, *roles["fixedEffects"], *roles["clusterBy"]]
    if weights is not None:
        referenced.append(weights["column"])
    _require(not set(referenced) & set(source_columns), "spec", "来源身份列不能成为模型变量。")
    for column in referenced:
        if column not in data.columns:
            raise EngineError("DATA_COLUMN_MISSING", "data缺少模型列。", field=f"data.{column}")
    numeric = [roles["dependent"], *regressors] + ([] if weights is None else [weights["column"]])
    for column in numeric:
        dtype = data[column].dtype
        _require(pd.api.types.is_numeric_dtype(dtype) and not pd.api.types.is_bool_dtype(dtype)
                 and not pd.api.types.is_complex_dtype(dtype), f"data.{column}", "仅支持直接数值列，不隐式转换或分类展开。")
    if weights is not None:
        values = data[weights["column"]].dropna().to_numpy()
        _require(bool(np.isfinite(values).all() and (values > 0).all()), "spec.execution.model.weights", "权重必须有限且严格为正；缺失由库规则处理。")
        if weights["type"] == "fweights":
            _require(bool((values % 1 == 0).all()) and sum(int(v) for v in values) <= 2**53 - 1,
                     "spec.execution.model.weights", "频数权重必须是正整数，统计N不能超过安全整数范围。")
    _require(version("pyfixest") == "0.60.0", "engine", "只支持已核pyfixest0.60.0。")
    originals = list(dict.fromkeys(referenced + source_columns))
    aliases = {column: f"ksv{i}" for i, column in enumerate(originals)}
    inverse = {alias: column for column, alias in aliases.items()}
    private = data[originals].copy(deep=True).reset_index(drop=True).rename(columns=aliases)
    private.attrs = {}
    private["ks_position"] = list(range(len(data)))
    private["ks_lineage_key"] = pd.Series(input_summary["row_ids"], dtype="string")
    formula = aliases[roles["dependent"]] + " ~ " + " + ".join(aliases[column] for column in regressors)
    if roles["fixedEffects"]:
        formula += " | " + " + ".join(aliases[column] for column in roles["fixedEffects"])
    weight_alias = None if weights is None else aliases[weights["column"]]
    cluster_aliases = [aliases[column] for column in roles["clusterBy"]]
    vcov = {model["vcov"]: "+".join(cluster_aliases)} if cluster_aliases else model["vcov"]

    import pyfixest as pf
    from pyfixest.demeaners import MapDemeaner
    from pyfixest.estimation.formula.model_matrix import create_model_matrix
    from pyfixest.estimation.formula.parse import Formula
    from pyfixest.estimation.internals.demean_ import demean_model
    from pyfixest.estimation.models.feols_ import Feols
    from .save_result import _from_pyfixest, _inference_metadata, _safe_count

    try:
        design = create_model_matrix(formula=Formula.parse(formula)[0], data=private.copy(deep=True),
            drop_singletons=model["fixef_rm"] == "singleton", drop_intercept=not model["intercept"], weights=weight_alias, context={})
        dropped = sorted(design.na_index)
        if any(type(i) is not int or not 0 <= i < len(data) for i in dropped):
            raise ValueError("invalid expected drop positions")
        expected_positions = [i for i in range(len(data)) if i not in design.na_index]
        if not expected_positions or design.dependent.index.tolist() != expected_positions:
            raise ValueError("expected positions unavailable")
        result = pf.feols(formula, private, vcov=vcov, weights=weight_alias,
            weights_type="aweights" if weights is None else weights["type"], ssc=model["ssc"].copy(),
            fixef_rm=model["fixef_rm"], collin_tol=model["collin_tol"], drop_intercept=not model["intercept"],
            copy_data=True, store_data=True, lean=False, context={})
        if type(result) is not Feols or result._method != "feols" or result._is_iv is not False:
            raise ValueError("unsupported native result")
        actual = result._data
        pd.testing.assert_frame_equal(actual.reset_index(drop=True), private.iloc[expected_positions].reset_index(drop=True), check_exact=True)
        if type(result._na_index) is not frozenset or result._na_index != design.na_index:
            raise ValueError("native drop positions differ")
        used_positions = actual["ks_position"].tolist()
        pd.testing.assert_frame_equal(result._Y_untransformed, design.dependent, check_exact=True)
        if result._fe is not None:
            pd.testing.assert_frame_equal(result._fe, design.fixed_effects, check_exact=True)
        elif design.fixed_effects is not None:
            raise ValueError("native fixed effects missing")
        actual_model = {"engine": "pyfixest.feols@" + version("pyfixest"), "intercept": not result._drop_intercept,
            "weights": None if not result._has_weights else {"column": inverse[result._weights_name], "type": result._weights_type},
            "vcov": result._vcov_type_detail, "ssc": result._ssc_dict.copy(),
            "fixef_rm": "singleton" if result._drop_singletons else "none", "collin_tol": result._collin_tol}
        if (_canonical_json(actual_model) != _canonical_json(model) or result._fml != formula
                or result._depvar != aliases[roles["dependent"]] or result._fixef != (" + ".join(aliases[c] for c in roles["fixedEffects"]) or None)
                or (result._clustervar or []) != cluster_aliases or result._is_clustered != bool(cluster_aliases)
                or result._has_fixef != bool(roles["fixedEffects"]) or result._context != {}
                or type(result._demeaner) is not MapDemeaner):
            raise ValueError("native parameters differ")
        expected_weights = (np.ones((len(expected_positions), 1)) if design.weights is None else design.weights.to_numpy())
        np.testing.assert_array_equal(result._weights, expected_weights)
        physical = len(used_positions)
        statistical = sum(int(v) for v in expected_weights.ravel()) if weights is not None and weights["type"] == "fweights" else physical
        if _safe_count(result._N_rows) != physical or _safe_count(result._N) != statistical:
            raise ValueError("native physical/statistical counts differ")
        expected_y, expected_x = design.dependent, design.independent
        if design.fixed_effects is not None:
            expected_y, expected_x, _ = demean_model(expected_y, expected_x, design.fixed_effects,
                expected_weights.ravel(), {}, design.na_index, result._demeaner)
        names, collinear = [str(n) for n in result._coefnames], [str(n) for n in result._collin_vars]
        all_terms = expected_x.columns.tolist()
        if (names != [n for n in all_terms if n not in collinear] or len(set(collinear)) != len(collinear)
                or any(n not in all_terms for n in collinear) or result._collin_index != ([n in collinear for n in all_terms] if collinear else [])):
            raise ValueError("native term mapping differs")
        expected_X = expected_x[names].to_numpy()
        scale = np.sqrt(expected_weights) if weights is not None else 1
        np.testing.assert_allclose(result._X_untransformed, expected_X, rtol=1e-10, atol=1e-12)
        np.testing.assert_allclose(result._X, expected_X * scale, rtol=1e-10, atol=1e-12)
        np.testing.assert_allclose(result._Y, expected_y.to_numpy() * scale, rtol=1e-10, atol=1e-12)
        if result._k != len(names) or not names:
            raise ValueError("native coefficient shape unavailable")
        for array, shape in ((result._beta_hat, (len(names),)), (result._se, (len(names),)), (result._vcov, (len(names), len(names)))):
            if array.shape != shape or not np.isfinite(array).all():
                raise ValueError("native mathematics unavailable")
        np.testing.assert_allclose(result._u_hat, result._Y.ravel() - result._X @ result._beta_hat, rtol=1e-10, atol=1e-12)
        if cluster_aliases:
            pd.testing.assert_frame_equal(result._cluster_df[cluster_aliases].reset_index(drop=True),
                actual[cluster_aliases].reset_index(drop=True), check_exact=True)
        extracted, _ = _from_pyfixest(result, None, None)
        inference = _inference_metadata(result, extracted)
        if inference["distribution"] != "t" or inference["df"] is None:
            raise ValueError("native inference unavailable")
        expected_summary = fingerprint_lineage(data.iloc[expected_positions], components=components)
        actual_sources = actual[[aliases[c] for c in source_columns]].rename(columns=inverse)
        actual_summary = fingerprint_lineage(actual_sources, components=components)
        if actual_summary != expected_summary or actual["ks_lineage_key"].tolist() != actual_summary["row_ids"]:
            raise ValueError("native source lineage differs")
        mapping = [[None if value is None or value is pd.NA else value for value in values]
                   for values in data[source_columns].itertuples(index=False, name=None)]
        term_map = lambda terms: [{"term": str(term), "column": inverse.get(str(term))} for term in terms]
        observations = {"schema": "killstata_managed_fit_observations", "version": 1, "library": "pyfixest", "library_version": "0.60.0",
            "entrypoint": "fit_managed_feols", "input": input_summary, "expected": expected_summary, "actual": actual_summary,
            "input_mapping": mapping, "used_mapping": [mapping[i].copy() for i in used_positions],
            "expected_positions": expected_positions, "used_positions": used_positions, "dropped_positions": dropped,
            "physical_count": physical, "statistical_nobs": statistical,
            "column_map": [{"original": c, "internal": aliases[c]} for c in originals],
            "term_map": term_map(names), "dropped_terms": term_map(collinear), "has_intercept": "Intercept" in names,
            "parameters": {**roles, "model": actual_model}, "extracted": extracted, "inference": inference}
        _canonical_json(observations)
        return result, observations
    except Exception as error:
        raise EngineError("METHOD_EXECUTION_FAILED", "固定PF拟合或实际观测交叉核对失败，未返回受管拟合事实。",
                          field="model", details={"error_type": type(error).__name__}) from error
