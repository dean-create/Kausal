"""供自由 Python 研究脚本复用的方法与身份核验入口，不建立研究工作流。"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .ar_f_result import read_ar_f_result_document, save_ar_f_result
from .dataprep import DataChecks, check_data_checks, checked_merge
from .duckdb_layer import query_readonly_table
from .errors import EngineError
from .ledger import SampleFlow, check_sample_flow, record_decision
from .plot_spec import (
    attach_plot_spec,
    build_event_study_spec,
    build_placebo_density_spec,
    build_rdd_binscatter_spec,
    build_scm_trajectory_spec,
    save_plot_spec,
    validate_plot_spec,
)
from .reference_anchors import extract_reference_anchors
from .registry import get_method
from .research_fit import fit_linearmodels_panel, fit_statsmodels_ols
from .research_identity import (
    compare_pairings,
    create_row_identity,
    hash_row_identities,
    make_read_identity,
    match_rows_one_to_one,
)
from .research_workspace import ResearchWorkspace
from .save_result import load_result, save_result, save_structured_result
from .sample_flow_appendix import export_appendix_a1
from .sdk_econometrics import (
    cluster_wald_f,
    dual_verify,
    fit_did_twfe,
    fit_discrete_count,
    fit_fe,
    fit_iv_2sls,
    fit_ols,
    fit_panel,
    fit_psm_aipw,
    fit_rdd,
    fit_staggered_did,
    wild_cluster_bootstrap,
)
from .sdk_features import (
    bin_quantiles,
    diff,
    industry_year_fe,
    interact,
    lag,
    lead,
    pct_change,
    rolling_stat,
    standardize,
    winsorize,
    within_demean,
)
from .sdk_types import EconometricResult, check_result_sanity
from .spec_curve import run_spec_curve, run_spec_curve_from_dict
from .staggered_did import sun_abraham_es
from .table1 import build_table1, export_table1, save_table1, validate_table1
from .tables import preview_table, read_table

spec_curve = run_spec_curve

__all__ = [
    "describe_method", "execute_method", "create_row_identity", "compare_pairings",
    "ResearchWorkspace", "match_rows_one_to_one", "save_result", "save_structured_result", "load_result",
    "SampleFlow", "record_decision", "check_sample_flow", "export_appendix_a1",
    "DataChecks", "checked_merge", "check_data_checks",
    "build_table1", "save_table1", "export_table1", "validate_table1",
    "build_event_study_spec", "build_placebo_density_spec", "build_rdd_binscatter_spec",
    "build_scm_trajectory_spec", "validate_plot_spec", "attach_plot_spec", "save_plot_spec",
    "read_table", "preview_table", "query_readonly_table", "extract_reference_anchors",
    "spec_curve", "run_spec_curve", "run_spec_curve_from_dict",
    "smoke_check", "recovery_check", "crosscheck",
    "ar_f_confidence_set", "save_ar_f_result", "read_ar_f_result_document",
    "make_read_identity", "hash_row_identities", "fit_statsmodels_ols", "fit_linearmodels_panel",
    "sun_abraham_es", "cluster_wald_f", "wild_cluster_bootstrap",
    "EconometricResult", "check_result_sanity", "dual_verify",
    "lag", "lead", "diff", "pct_change", "within_demean", "standardize",
    "winsorize", "interact", "industry_year_fe", "bin_quantiles", "rolling_stat",
    "fit_ols", "fit_fe", "fit_iv_2sls", "fit_did_twfe", "fit_staggered_did",
    "fit_rdd", "fit_psm_aipw", "fit_discrete_count", "fit_panel",
]


def recovery_check(*args: Any, **kwargs: Any) -> dict[str, Any]:
    """延迟加载 validation.recovery_check，保持 research 顶层无科学计算库导入。"""
    from .validation import recovery_check as _recovery_check

    return _recovery_check(*args, **kwargs)


def crosscheck(*args: Any, **kwargs: Any) -> dict[str, Any]:
    """延迟加载 validation.crosscheck，保持 research 顶层无科学计算库导入。"""
    from .validation import crosscheck as _crosscheck

    return _crosscheck(*args, **kwargs)


def ar_f_confidence_set(*args: Any, **kwargs: Any) -> dict[str, Any]:
    """延迟加载 ar_f.ar_f_confidence_set，保持 research 顶层无科学计算库导入。"""
    from .ar_f import ar_f_confidence_set as _ar_f_confidence_set

    return _ar_f_confidence_set(*args, **kwargs)


def smoke_check(
    estimator: Any,
    simulate: Any,
    truth: float,
    *,
    seed: int = 20261201,
    min_ratio: float = 0.1,
    max_ratio: float = 10.0,
    name: str = "估计量",
    path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """延迟加载 validation.smoke_check，保持 research 顶层无科学计算库导入。"""
    from .validation import smoke_check as _smoke_check

    return _smoke_check(
        estimator,
        simulate,
        truth,
        seed=seed,
        min_ratio=min_ratio,
        max_ratio=max_ratio,
        name=name,
        path=path,
    )


def _method_id(value: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise EngineError("INVALID_ARGUMENT", "method_id 必须是非空字符串。", field="method_id")
    return value.strip()


def _request(operation: str, payload: dict[str, Any]) -> dict[str, Any]:
    from . import protocol

    response = protocol.handle_request({
        "protocol_version": protocol.PROTOCOL_VERSION,
        "request_id": "research-api",
        "operation": operation,
        "payload": payload,
    })
    if not response["ok"]:
        error = response["error"]
        raise EngineError(
            code=error["code"],
            message_zh=error["message_zh"],
            retryable=error["retryable"],
            method_id=error["method_id"],
            field=error["field"],
            details=error["details"],
        )
    return response["result"]


def describe_method(method_id: str) -> dict[str, Any]:
    """公开 Registry 的完整方法说明与 Schema。"""
    return _request("describe", {"method_id": _method_id(method_id)})


def _path(value: str | os.PathLike[str], field: str, method_id: str) -> Path:
    try:
        raw = os.fspath(value)
    except TypeError as error:
        raise EngineError(
            "INVALID_ARGUMENT", f"{field} 必须是非空文本路径。", method_id=method_id, field=field,
        ) from error
    if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是非空文本路径。", method_id=method_id, field=field)
    return Path(raw).absolute()


def execute_method(
    method_id: str,
    *,
    data_path: str | os.PathLike[str],
    output_dir: str | os.PathLike[str],
    arguments: dict[str, Any],
) -> dict[str, Any]:
    """复用统一 input/preflight/snapshot/output 校验，返回原方法 payload。

    不授予样本变更权限，不注入 runtime context；失败抛出 EngineError。
    Registry 只界定本入口可复用的方法，不限制脚本使用 numpy/pandas 等库。
    """
    method_id = _method_id(method_id)
    spec = get_method(method_id)
    if not isinstance(arguments, dict):
        raise EngineError("INVALID_ARGUMENT", "arguments 必须是 dict。", method_id=method_id, field="arguments")
    source = _path(data_path, "data_path", method_id)
    destination = _path(output_dir, "output_dir", method_id)
    if not source.is_file():
        raise EngineError("DATA_FILE_NOT_FOUND", "data_path 必须指向现有数据文件。", method_id=method_id, field="data_path")
    # 不提前创建目录；拒绝已有文件及作为祖先目录的文件，避免写入后才报错。
    if any(path.exists() and not path.is_dir() for path in (destination, *destination.parents)):
        raise EngineError("INVALID_ARGUMENT", "output_dir 或其父路径不是目录。", method_id=method_id, field="output_dir")
    try:
        result = _request("execute", {
            "method_id": method_id,
            "data_path": str(source),
            "output_dir": str(destination),
            "arguments": arguments,
        })
    except EngineError as error:
        # 条件必填 runtime 也由实际 input/handler 校验拒绝，不维护方法名单。
        if spec.runtime_injected_fields:
            raise EngineError(
                code=error.code,
                message_zh=error.message_zh + (
                    "\n此方法声明了 runtime context 字段；本研究 API 不注入路径或数据血缘，"
                    "不提供 datasetId/stageId 等占位值。若错误涉及必需的 context，"
                    "请使用已有 context 入口，或在取得所需研究决策后直接用 pandas 处理。"
                ),
                retryable=error.retryable,
                method_id=error.method_id,
                field=error.field,
                details=error.details,
            ) from error
        raise
    return result["payload"]
