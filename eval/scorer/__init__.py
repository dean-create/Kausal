"""KillStata `/eval/` 确定性评分与 Schema 校验模块。"""

from .score_submission import (
    SCORER_VERSION,
    SchemaValidationError,
    load_json_strict,
    load_schema,
    score_submission,
    validate_against_schema,
)

__all__ = [
    "SCORER_VERSION",
    "SchemaValidationError",
    "load_json_strict",
    "load_schema",
    "score_submission",
    "validate_against_schema",
]
