"""实验性原生拟合入口；进程内行身份绑定不授来源认证或研究执行权限。"""

from __future__ import annotations

import json
import math
import weakref
from dataclasses import dataclass
from numbers import Integral, Real
from typing import Any

from .errors import EngineError
from .research_identity import _columns, _frame, _identity_values, _text, hash_row_identities

__all__ = ["fit_statsmodels_ols", "fit_linearmodels_panel"]


@dataclass(frozen=True)
class _SampleBinding:
    result: weakref.ReferenceType
    raw: weakref.ReferenceType
    model: weakref.ReferenceType
    formula_engine: str
    components: tuple
    input_ids: tuple
    used_ids: tuple
    input_summary: tuple
    used_summary: tuple
    missing: tuple
    endog: Any
    exog: Any
    mathematics: str


_BINDINGS: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()


def _missing_positions(model: Any, count: int) -> tuple:
    import numpy as np

    value = model.data.missing_row_idx
    if not isinstance(value, (list, tuple, np.ndarray)) or (isinstance(value, np.ndarray) and value.ndim != 1):
        raise ValueError("missing positions unavailable")
    if any(not isinstance(i, Integral) or isinstance(i, (bool, np.bool_)) or not 0 <= i < count for i in value):
        raise ValueError("invalid missing positions")
    positions = tuple(int(i) for i in value)
    if len(set(positions)) != len(positions):
        raise ValueError("duplicate missing positions")
    return positions


def _design(result: Any, model: Any, count: int):
    import numpy as np

    endog, exog = np.asarray(model.endog), np.asarray(model.exog)
    if endog.ndim != 1 or exog.ndim != 2 or endog.shape[0] != count or exog.shape[0] != count:
        raise ValueError("design row count mismatch")
    for nobs in (result.nobs, result._results.nobs):
        if isinstance(nobs, (bool, np.bool_)) or not isinstance(nobs, Real) or not math.isfinite(nobs) or nobs != count:
            raise ValueError("nobs mismatch")
    return endog, exog


def _mathematics(result: Any) -> str:
    # writer后续反向查绑定时仍可安全懒导入；不调用写盘入口，不另造数值提取器。
    from .save_result import _from_statsmodels, _inference_metadata

    record, _ = _from_statsmodels(result, None, None)
    record["inference"] = _inference_metadata(result, record)
    return json.dumps(record, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))


def _formula_engine() -> str:
    from statsmodels.formula._manager import FormulaManager

    return FormulaManager().engine


def _supported(result: Any, model: Any) -> bool:
    from importlib.metadata import version
    from statsmodels.regression.linear_model import OLS, OLSResults, RegressionResultsWrapper
    from patsy.design_info import DesignInfo
    from .save_result import _version_at_least

    return (_version_at_least(version("statsmodels"), (0, 15, 0))
            and type(model.data.model_spec) is DesignInfo
            and type(result) is RegressionResultsWrapper
            and type(result._results) is OLSResults and type(model) is OLS
            and result.model is model and result._results.model is model)


def _lookup_model_sample(result: Any) -> dict | None:
    """只返回当前原生对象仍满足守卫时的新投影；未登记/失证返回None。"""
    import numpy as np

    try:
        binding = _BINDINGS.get(result)
        if binding is None:
            return None
        if isinstance(binding, _PanelSampleBinding):
            return _lookup_panel_sample(result, binding)
        model = binding.model()
        if (binding.formula_engine != "patsy" or binding.result() is not result
                or binding.raw() is not result._results
                or model is None or not _supported(result, model)
                or _missing_positions(model, len(binding.input_ids)) != binding.missing):
            return None
        endog, exog = _design(result, model, len(binding.used_ids))
        if any(current.dtype != frozen.dtype or not np.array_equal(current, frozen, equal_nan=True)
               for current, frozen in ((endog, binding.endog), (exog, binding.exog))):
            return None
        if _mathematics(result) != binding.mathematics:
            return None
        from importlib.metadata import version
        return {"library": "statsmodels", "library_version": version("statsmodels"), "entrypoint": "fit_statsmodels_ols",
                "components": [dict(zip(("column", "source_ref", "namespace"), component)) for component in binding.components],
                "input": dict(binding.input_summary), "used": dict(binding.used_summary)}
    except Exception:  # 绑定是辅助证据；对象改动/提取失败不改变原生结果。
        return None


def fit_statsmodels_ols(formula: str, data: Any, *, components: list | tuple, fit_kwargs: dict | None = None):
    """显式实验性SM公式OLS，返回本次原生结果；不授执行或样本变更权限。

    固定data-only eval_env=-1，允许库内置公式转换，不捕获调用者局部变量或外部函数。
    对照原生调用须使用同一formula/data/eval_env=-1/fit_kwargs。先私有深拷贝DataFrame，
    fit_kwargs仅浅拷贝后原样传给.fit，不对齐groups或改推断。额外copy与数学投影成本未测。
    仅当前已核patsy backend提供绑定；其它backend仍原生拟合但不绑定，不切换全局backend。
    绑定记录本次拟合backend，之后的全局backend切换不改变已完成拟合的事实。
    本次缺失位置只绑定调用方声明的身份，不授matched、managed或provenance_verified。
    原生构造/fit异常原样抛；成功但绑定证据不足时返回原结果，不登记绑定。
    """
    import pandas as pd

    if not isinstance(formula, str) or not formula.strip():
        raise EngineError("INVALID_ARGUMENT", "formula必须是非空文本。", field="formula")
    if type(data) is not pd.DataFrame:
        raise EngineError("INVALID_ARGUMENT", "data必须是普通pandas DataFrame。", field="data")
    _frame(data, "data")
    if fit_kwargs is not None and not isinstance(fit_kwargs, dict):
        raise EngineError("INVALID_ARGUMENT", "fit_kwargs必须是None或dict。", field="fit_kwargs")
    private_data = data.copy(deep=True)
    input_summary = hash_row_identities(private_data, components=components)
    declarations = tuple(tuple(item) for item in components)
    columns = [item[0] for item in declarations]
    input_ids = tuple(zip(*(_identity_values(private_data, column, "data")[0] for column in columns)))
    options = {} if fit_kwargs is None else fit_kwargs.copy()

    import statsmodels.formula.api as smf

    try:
        formula_engine = _formula_engine()
    except Exception:
        formula_engine = None
    model = smf.ols(formula, data=private_data, eval_env=-1)
    try:
        missing = _missing_positions(model, len(input_ids))
    except Exception:
        missing = None
    result = model.fit(**options)
    try:
        if (formula_engine != "patsy" or missing is None or not _supported(result, model)
                or _missing_positions(model, len(input_ids)) != missing):
            return result
        missing_set = set(missing)
        used_ids = tuple(row for i, row in enumerate(input_ids) if i not in missing_set)
        endog, exog = _design(result, model, len(used_ids))
        used_frame = pd.DataFrame(used_ids, columns=columns, dtype=object)
        used_summary = hash_row_identities(used_frame, components=declarations)
        endog, exog = endog.copy(), exog.copy()
        endog.setflags(write=False); exog.setflags(write=False)
        _BINDINGS[result] = _SampleBinding(weakref.ref(result), weakref.ref(result._results), weakref.ref(model),
            formula_engine, declarations, input_ids, used_ids, tuple(input_summary.items()), tuple(used_summary.items()),
            missing, endog, exog, _mathematics(result))
    except Exception:
        pass  # 有效原生拟合不因辅助身份绑定失败而被替换或重拟合。
    return result


@dataclass(frozen=True)
class _PanelSampleBinding:
    result: weakref.ReferenceType
    model: weakref.ReferenceType
    components: tuple
    input_ids: tuple
    used_ids: tuple
    input_summary: tuple
    used_summary: tuple
    masks: tuple
    original_index: Any
    panels: tuple
    mathematics: str


def _panel_masks(model: Any, count: int) -> tuple:
    import numpy as np

    not_null, singleton = model.not_null, model._singleton_index
    if type(not_null) is not np.ndarray or not_null.dtype != np.dtype(bool) or not_null.shape != (count,):
        raise ValueError("invalid nonmissing mask")
    if singleton is not None and (type(singleton) is not np.ndarray or singleton.dtype != np.dtype(bool)
                                  or singleton.shape != (int(not_null.sum()),)):
        raise ValueError("invalid singleton mask")
    return tuple(bool(i) for i in not_null), None if singleton is None else tuple(bool(i) for i in singleton)


def _panel_design(result: Any, model: Any, count: int) -> tuple:
    import numpy as np
    from importlib.metadata import version
    from linearmodels.panel.model import PanelOLS
    from linearmodels.panel.results import PanelEffectsResults
    from .save_result import _version_at_least

    if not _version_at_least(version("linearmodels"), (7, 0)) or type(result) is not PanelEffectsResults or type(model) is not PanelOLS or result.model is not model:
        raise ValueError("unsupported panel result")
    if isinstance(result.nobs, (bool, np.bool_)) or not isinstance(result.nobs, Real) or not math.isfinite(result.nobs) or result.nobs != count:
        raise ValueError("panel row count mismatch")
    panels = []
    for name in ("dependent", "exog", "weights"):
        panel = getattr(model, name)
        values = np.asarray(panel.values2d)
        if values.ndim != 2 or values.shape[0] != count or (name != "exog" and values.shape[1] != 1):
            raise ValueError("panel design shape mismatch")
        panels.append((name, values, panel.index, panel.dataframe.columns))
    return tuple(panels)


def _panel_mathematics(result: Any) -> str:
    from .save_result import _from_linearmodels, _inference_metadata

    record, _ = _from_linearmodels(result, None, None)
    record["inference"] = _inference_metadata(result, record)
    return json.dumps(record, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))


def _lookup_panel_sample(result: Any, binding: _PanelSampleBinding) -> dict | None:
    import numpy as np
    import pandas as pd

    model = binding.model()
    if binding.result() is not result or model is None or result.model is not model:
        return None
    if _panel_masks(model, len(binding.input_ids)) != binding.masks:
        return None
    if type(result._not_null) is not np.ndarray or result._not_null.dtype != np.dtype(bool) or tuple(result._not_null) != binding.masks[0]:
        return None
    for index in (model._original_index, result._original_index):
        pd.testing.assert_index_equal(index, binding.original_index, exact=True)
    panels = _panel_design(result, model, len(binding.used_ids))
    for current, frozen in zip(panels, binding.panels):
        if current[1].dtype != frozen[1].dtype or not np.array_equal(current[1], frozen[1], equal_nan=True):
            return None
        pd.testing.assert_index_equal(current[2], frozen[2], exact=True)
        pd.testing.assert_index_equal(current[3], frozen[3], exact=True)
    if _panel_mathematics(result) != binding.mathematics:
        return None
    from importlib.metadata import version
    return {"library": "linearmodels", "library_version": version("linearmodels"), "entrypoint": "fit_linearmodels_panel",
            "components": [dict(zip(("column", "source_ref", "namespace"), component)) for component in binding.components],
            "input": dict(binding.input_summary), "used": dict(binding.used_summary)}


def fit_linearmodels_panel(dependent: str, exog: list | tuple, data: Any, *, components: list | tuple,
                          weights: str | None = None, entity_effects: bool = False, time_effects: bool = False,
                          singletons: bool = True, drop_absorbed: bool = False, check_rank: bool = True,
                          fit_kwargs: dict | None = None):
    """实验性原生PanelOLS列入口；不加截距、不排序或改面板键，不授执行权限。

    data为两层MultiIndex，y/x/weights均从同一私有副本按显式列取出。singletons=True
    沿原生语义保留单例；fit_kwargs浅复制原样传.fit，不自动对齐clusters或改推断。
    仅7.0精确对象提供进程内绑定；ID/来源仍声明，alignment/来源认证不自动升级。
    构造/fit异常原样抛；拟合成功但辅助证据不足保原结果，不重拟合或猜身份。
    复制实际设计/身份和数学投影的额外成本未测，当前不支持other_effects/IV。
    """
    import numpy as np
    import pandas as pd

    if type(data) is not pd.DataFrame:
        raise EngineError("INVALID_ARGUMENT", "data必须是普通pandas DataFrame。", field="data")
    _frame(data, "data")
    if not isinstance(data.index, pd.MultiIndex) or data.index.nlevels != 2:
        raise EngineError("INVALID_ARGUMENT", "data必须已有两层面板MultiIndex。", field="data.index")
    dependent, exog = _text(dependent, "dependent", 256), _columns(exog, "exog")
    weights = None if weights is None else _text(weights, "weights", 256)
    for column in [dependent, *exog, *([] if weights is None else [weights])]:
        if column not in data.columns:
            raise EngineError("DATA_COLUMN_MISSING", "data缺少显式模型列。", field=f"data.{column}")
    for name, value in (("entity_effects", entity_effects), ("time_effects", time_effects),
                        ("singletons", singletons), ("drop_absorbed", drop_absorbed), ("check_rank", check_rank)):
        if type(value) is not bool:
            raise EngineError("INVALID_ARGUMENT", f"{name}必须是bool。", field=name)
    if fit_kwargs is not None and not isinstance(fit_kwargs, dict):
        raise EngineError("INVALID_ARGUMENT", "fit_kwargs必须是None或dict。", field="fit_kwargs")
    private_data = data.copy(deep=True)
    input_summary = hash_row_identities(private_data, components=components)
    declarations = tuple(tuple(item) for item in components)
    columns = [item[0] for item in declarations]
    input_ids = tuple(zip(*(_identity_values(private_data, column, "data")[0] for column in columns)))
    options = {} if fit_kwargs is None else fit_kwargs.copy()

    from linearmodels.panel import PanelOLS

    model = PanelOLS(private_data[dependent], private_data[exog],
        weights=None if weights is None else private_data[weights], entity_effects=entity_effects,
        time_effects=time_effects, singletons=singletons, drop_absorbed=drop_absorbed, check_rank=check_rank)
    try:
        masks = _panel_masks(model, len(input_ids))
    except Exception:
        masks = None
    result = model.fit(**options)
    try:
        if masks is None or _panel_masks(model, len(input_ids)) != masks:
            return result
        positions = np.flatnonzero(masks[0])
        if masks[1] is not None:
            positions = positions[~np.asarray(masks[1], dtype=bool)]
        used_ids = tuple(input_ids[i] for i in positions)
        panels = _panel_design(result, model, len(used_ids))
        if not model._original_index.equals(private_data.index):
            return result
        frozen = []
        for name, values, index, labels in panels:
            if not index.equals(private_data.index.take(positions)):
                return result
            values = values.copy(); values.setflags(write=False)
            frozen.append((name, values, index.copy(deep=True), labels.copy(deep=True)))
        used_summary = hash_row_identities(pd.DataFrame(used_ids, columns=columns, dtype=object), components=declarations)
        binding = _PanelSampleBinding(weakref.ref(result), weakref.ref(model), declarations, input_ids, used_ids,
            tuple(input_summary.items()), tuple(used_summary.items()), masks, model._original_index.copy(deep=True),
            tuple(frozen), _panel_mathematics(result))
        if _lookup_panel_sample(result, binding) is not None:
            _BINDINGS[result] = binding
    except Exception:
        pass  # 辅助身份失证不改变有效原生拟合，也不再拟合。
    return result
