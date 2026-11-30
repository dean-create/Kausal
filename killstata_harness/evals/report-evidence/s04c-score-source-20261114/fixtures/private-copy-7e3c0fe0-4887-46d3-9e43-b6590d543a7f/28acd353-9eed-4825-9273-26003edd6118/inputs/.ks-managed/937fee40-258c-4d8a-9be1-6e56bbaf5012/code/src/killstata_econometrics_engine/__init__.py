"""KillStata 的独立 Python 计量引擎。"""

from .registry import REGISTRY_VERSION, get_method, method_catalog, search_methods
from .research import (
    ResearchWorkspace, compare_pairings, create_row_identity, describe_method, execute_method,
    match_rows_one_to_one,
    make_read_identity, hash_row_identities, fit_statsmodels_ols, fit_linearmodels_panel,
)

PROTOCOL_VERSION = 1

__all__ = [
    "PROTOCOL_VERSION", "REGISTRY_VERSION", "get_method", "method_catalog", "search_methods",
    "describe_method", "execute_method", "create_row_identity", "compare_pairings",
    "ResearchWorkspace", "match_rows_one_to_one",
    "make_read_identity", "hash_row_identities", "fit_statsmodels_ols", "fit_linearmodels_panel",
]
