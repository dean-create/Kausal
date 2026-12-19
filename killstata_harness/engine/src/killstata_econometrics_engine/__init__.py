"""Kausal 的独立 Python 计量引擎（PEP 562 惰性导出，避免子命令冷启动加载无关依赖）。"""
from __future__ import annotations

from typing import Any

PROTOCOL_VERSION = 1

_REGISTRY_EXPORTS = frozenset({
    "REGISTRY_VERSION",
    "get_method",
    "method_catalog",
    "search_methods",
})

_RESEARCH_EXPORTS = frozenset({
    "DataChecks",
    "EconometricResult",
    "ResearchWorkspace",
    "SampleFlow",
    "bin_quantiles",
    "check_result_sanity",
    "checked_merge",
    "cluster_wald_f",
    "compare_pairings",
    "create_row_identity",
    "describe_method",
    "diff",
    "dual_verify",
    "execute_method",
    "fit_did_twfe",
    "fit_discrete_count",
    "fit_fe",
    "fit_iv_2sls",
    "fit_linearmodels_panel",
    "fit_ols",
    "fit_panel",
    "fit_psm_aipw",
    "fit_rdd",
    "fit_staggered_did",
    "fit_statsmodels_ols",
    "hash_row_identities",
    "industry_year_fe",
    "interact",
    "lag",
    "lead",
    "load_result",
    "make_read_identity",
    "match_rows_one_to_one",
    "pct_change",
    "read_table",
    "record_decision",
    "rolling_stat",
    "save_result",
    "save_structured_result",
    "smoke_check",
    "standardize",
    "sun_abraham_es",
    "wild_cluster_bootstrap",
    "winsorize",
    "within_demean",
})

__all__ = [
    "PROTOCOL_VERSION", "REGISTRY_VERSION", "get_method", "method_catalog", "search_methods",
    "describe_method", "execute_method", "create_row_identity", "compare_pairings",
    "ResearchWorkspace", "match_rows_one_to_one",
    "SampleFlow", "read_table", "DataChecks", "checked_merge", "record_decision",
    "make_read_identity", "hash_row_identities", "fit_statsmodels_ols", "fit_linearmodels_panel",
    "save_result", "save_structured_result", "load_result", "smoke_check", "sun_abraham_es", "cluster_wald_f", "wild_cluster_bootstrap",
    "EconometricResult", "check_result_sanity", "dual_verify",
    "lag", "lead", "diff", "pct_change", "within_demean", "standardize",
    "winsorize", "interact", "industry_year_fe", "bin_quantiles", "rolling_stat",
    "fit_ols", "fit_fe", "fit_iv_2sls", "fit_did_twfe", "fit_staggered_did",
    "fit_rdd", "fit_psm_aipw", "fit_discrete_count", "fit_panel",
]


def __getattr__(name: str) -> Any:
    if name in _REGISTRY_EXPORTS:
        from . import registry

        val = getattr(registry, name)
        globals()[name] = val
        return val
    if name in _RESEARCH_EXPORTS:
        from . import research

        val = getattr(research, name)
        globals()[name] = val
        return val
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))
