from __future__ import annotations

import json
import math
import platform
import sys
from collections.abc import Callable, Iterator
from contextlib import contextmanager, nullcontext
from typing import Any

from pydantic import ValidationError

from .errors import EngineError, classify_exception
from .source_snapshot import stable_source_copy
from .preflight import preflight_method
from .result_models import CapabilityResult, OutputContractError, validate_method_payload
from .registry import REGISTRY_VERSION, describe_method, get_method, method_catalog, search_methods

PROTOCOL_VERSION = 2
SUPPORTED_PROTOCOL_VERSIONS = {1, PROTOCOL_VERSION}


@contextmanager
def _execution_snapshot(data_path: str) -> Iterator[str]:
    """Copy one stable source-file version for preflight and the estimator to share."""
    with stable_source_copy(data_path) as snapshot:
        yield snapshot


def _success(request_id: str, result: dict[str, Any], protocol_version: int = PROTOCOL_VERSION) -> dict[str, Any]:
    return {"protocol_version": protocol_version, "request_id": request_id, "type": "result", "ok": True, "result": result}


def _failure(request_id: str, error: EngineError, protocol_version: int = PROTOCOL_VERSION) -> dict[str, Any]:
    return {"protocol_version": protocol_version, "request_id": request_id, "type": "error", "ok": False, "error": error.as_dict()}


def _has_surrogate(text: str) -> bool:
    return any(0xD800 <= ord(char) <= 0xDFFF for char in text)


def _sanitize_utf8_text(text: str) -> str:
    if not _has_surrogate(text):
        return text
    return text.encode("utf-8", errors="replace").decode("utf-8")


def _reject_nonfinite(constant: str) -> Any:
    raise ValueError(f"JSON 不允许非有限数值常量：{constant}")


def _parse_finite_float(token: str) -> float:
    value = float(token)
    if not math.isfinite(value):
        raise ValueError(f"JSON 不允许非有限浮点数：{token}")
    return value


def _reject_surrogates(root: Any) -> None:
    stack = [root]
    while stack:
        current = stack.pop()
        if isinstance(current, str):
            if _has_surrogate(current):
                raise EngineError("INVALID_JSON", "JSON 请求包含无效的 UTF-16 代理字符。")
        elif isinstance(current, dict):
            for key, item in current.items():
                if isinstance(key, str) and _has_surrogate(key):
                    raise EngineError("INVALID_JSON", "JSON 请求包含无效的 UTF-16 代理字符。")
                stack.append(item)
        elif isinstance(current, list):
            stack.extend(current)


def _json_safe(value: Any) -> Any:
    """递归清理协议帧中的非 JSON 值，避免错误响应导致 JSONL 进程崩溃。"""
    if isinstance(value, BaseException):
        return _sanitize_utf8_text(str(value))
    if isinstance(value, str):
        return _sanitize_utf8_text(value)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {
            _sanitize_utf8_text(key) if isinstance(key, str) else key: _json_safe(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_json_safe(item) for item in value]
    if isinstance(value, tuple):
        return [_json_safe(item) for item in value]
    return value


def _validation_error_message(path: str, issue: dict[str, Any]) -> str:
    """把 Pydantic 的机器错误转成模型和用户都能执行下一步的中文提示。"""
    error_type = issue.get("type")
    value = issue.get("input")
    if error_type == "missing":
        return f"缺少必填参数：{path}。"
    if error_type == "extra_forbidden":
        return f"参数包含未定义字段：{path}。请按 describe 返回的 Schema 删除该字段，不要猜测方法参数。"
    if error_type in {"string_type", "string_sub_type"}:
        return f"参数 {path} 类型错误，应为字符串。"
    if error_type in {"list_type", "list_sub_type"}:
        return f"参数 {path} 类型错误，应为数组。"
    if error_type in {"dict_type", "dict_sub_type"}:
        return f"参数 {path} 类型错误，应为对象。"
    if error_type in {"bool_type", "bool_parsing"}:
        return f"参数 {path} 类型错误，应为布尔值 true 或 false。"
    if error_type in {"int_type", "int_parsing"}:
        return f"参数 {path} 类型错误，应为整数。"
    if error_type in {"float_type", "float_parsing"}:
        return f"参数 {path} 类型错误，应为数字。"
    if error_type in {"literal_error", "enum"}:
        expected = issue.get("ctx", {}).get("expected")
        if isinstance(expected, str):
            expected = expected.replace("'", "").replace(", ", "、").replace(" or ", "、")
        return f"参数 {path} 取值不受支持：{value!r}。允许值为：{expected or '请以 describe 返回的枚举为准'}。"
    if error_type == "string_too_short":
        minimum = issue.get("ctx", {}).get("min_length")
        return f"参数 {path} 长度不足，至少需要 {minimum} 个字符。"
    if error_type == "too_short":
        minimum = issue.get("ctx", {}).get("min_length")
        return f"参数 {path} 项数不足，至少需要 {minimum} 项。"
    if error_type == "too_long":
        maximum = issue.get("ctx", {}).get("max_length")
        return f"参数 {path} 最多允许 {maximum} 项。"
    return f"参数 {path} 不符合方法 Schema：{issue.get('msg', '请核对字段、类型和取值')}。"


def _validate_arguments(
    method_id: str,
    arguments: dict[str, Any],
    runtime: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """分离不可信模型参数与 Harness 注入字段，再由 Registry Pydantic 统一校验。"""
    spec = get_method(method_id)
    runtime_fields = set(spec.runtime_injected_fields)
    model_runtime_fields = set(arguments) & runtime_fields
    if model_runtime_fields:
        field = sorted(model_runtime_fields)[0]
        raise EngineError(
            "INVALID_ARGUMENT",
            f"arguments 不得包含由 Harness 注入的 runtime 字段：{field}。",
            method_id=method_id,
            field=field,
        )
    runtime = runtime or {}
    unexpected_runtime_fields = set(runtime) - runtime_fields
    if unexpected_runtime_fields:
        field = sorted(unexpected_runtime_fields)[0]
        raise EngineError(
            "INVALID_ARGUMENT",
            f"Harness runtime 包含方法未声明的字段：{field}。",
            method_id=method_id,
            field=field,
        )
    validation_arguments = {**arguments, **runtime}
    try:
        validated = spec.input_model.model_validate(validation_arguments)
    except ValidationError as error:
        issue = error.errors()[0]
        path = ".".join(str(part) for part in issue.get("loc", ())) or "arguments"
        field = path.split(".", 1)[0]
        raise EngineError(
            "INVALID_ARGUMENT",
            _validation_error_message(path, issue),
            method_id=method_id,
            field=field,
            details={"validation_errors": error.errors()},
        ) from error
    # 默认值进入执行 payload，None 不进入，避免给旧 runner 注入无意义字段。
    return validated.model_dump(exclude_none=True)


def handle_request(
    request: dict[str, Any],
    emit_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    request_id = str(request.get("request_id", ""))
    requested_version = request.get("protocol_version")
    is_supported_version = (
        isinstance(requested_version, int)
        and not isinstance(requested_version, bool)
        and requested_version in SUPPORTED_PROTOCOL_VERSIONS
    )
    protocol_version = requested_version if is_supported_version else PROTOCOL_VERSION
    if not request_id:
        return _failure("", EngineError("INVALID_REQUEST", "请求缺少 request_id。"), protocol_version)
    if not is_supported_version:
        return _failure(request_id, EngineError("PROTOCOL_VERSION_UNSUPPORTED", f"不支持的引擎协议版本：{request.get('protocol_version')}。"), protocol_version)
    operation = request.get("operation")
    payload = request.get("payload")
    if not isinstance(payload, dict):
        return _failure(request_id, EngineError("INVALID_REQUEST", "payload 必须是 JSON 对象。"), protocol_version)
    try:
        if operation == "health":
            return _success(request_id, {
                "protocol_version": protocol_version,
                "registry_version": REGISTRY_VERSION,
                "python_version": platform.python_version(),
                "engine": "killstata-econometrics-engine",
                "method_count": len(method_catalog()),
            }, protocol_version)
        if operation == "catalog":
            return _success(request_id, {"registry_version": REGISTRY_VERSION, "methods": method_catalog()}, protocol_version)
        if operation == "search":
            query = payload.get("query")
            if not isinstance(query, str):
                raise EngineError("INVALID_ARGUMENT", "search 的 query 必须是字符串。", field="query")
            limit = payload.get("limit", 3)
            if not isinstance(limit, int) or isinstance(limit, bool):
                raise EngineError("INVALID_ARGUMENT", "search 的 limit 必须是整数。", field="limit")
            matches = search_methods(query, limit)
            return _success(request_id, {
                "registry_version": REGISTRY_VERSION,
                "methods": [describe_method(item["method_id"]) for item in matches],
            }, protocol_version)
        if operation == "describe":
            method_id = payload.get("method_id")
            if not isinstance(method_id, str) or not method_id.strip():
                raise EngineError("INVALID_ARGUMENT", "describe 的 method_id 不能为空。", field="method_id")
            return _success(request_id, describe_method(method_id.strip()), protocol_version)
        if operation == "validate":
            method_id = payload.get("method_id")
            if not isinstance(method_id, str) or not method_id.strip():
                raise EngineError("INVALID_ARGUMENT", "validate 的 method_id 不能为空。", field="method_id")
            arguments = payload.get("arguments")
            if not isinstance(arguments, dict):
                raise EngineError("INVALID_ARGUMENT", "validate 的 arguments 必须是 JSON 对象。", method_id=method_id, field="arguments")
            runtime = payload.get("runtime", {})
            if not isinstance(runtime, dict):
                raise EngineError("INVALID_ARGUMENT", "validate 的 runtime 必须是 JSON 对象。", method_id=method_id, field="runtime")
            normalized = _validate_arguments(method_id.strip(), arguments, runtime)
            spec = get_method(method_id.strip())
            return _success(request_id, {
                "registry_version": REGISTRY_VERSION,
                "method_id": method_id.strip(),
                "arguments": {key: value for key, value in normalized.items() if key not in spec.runtime_injected_fields},
            }, protocol_version)
        if operation == "preflight":
            method_id = payload.get("method_id")
            if not isinstance(method_id, str) or not method_id.strip():
                raise EngineError("INVALID_ARGUMENT", "preflight 的 method_id 不能为空。", field="method_id")
            arguments = payload.get("arguments")
            if not isinstance(arguments, dict):
                raise EngineError("INVALID_ARGUMENT", "preflight 的 arguments 必须是 JSON 对象。", method_id=method_id, field="arguments")
            runtime = payload.get("runtime", {})
            if not isinstance(runtime, dict):
                raise EngineError("INVALID_ARGUMENT", "preflight 的 runtime 必须是 JSON 对象。", method_id=method_id, field="runtime")
            normalized = _validate_arguments(method_id.strip(), arguments, runtime)
            data_path = payload.get("data_path")
            if not isinstance(data_path, str) or not data_path.strip():
                raise EngineError("INVALID_ARGUMENT", "preflight 的 data_path 必须是非空字符串。", method_id=method_id, field="data_path")
            result = preflight_method(method_id.strip(), data_path, normalized)
            result_payload = result.model_dump(mode="json")
            spec = get_method(method_id.strip())
            result_payload["normalized_arguments"] = {
                key: value for key, value in normalized.items() if key not in spec.runtime_injected_fields
            }
            return _success(request_id, result_payload, protocol_version)
        if operation == "execute":
            method_id = payload.get("method_id")
            if not isinstance(method_id, str) or not method_id.strip():
                raise EngineError("INVALID_ARGUMENT", "execute 的 method_id 不能为空。", field="method_id")
            spec = get_method(method_id.strip())
            arguments = payload.get("arguments")
            if not isinstance(arguments, dict):
                raise EngineError("INVALID_ARGUMENT", "execute 的 arguments 必须是 JSON 对象。", method_id=method_id, field="arguments")
            runtime = payload.get("runtime", {})
            if not isinstance(runtime, dict):
                raise EngineError("INVALID_ARGUMENT", "execute 的 runtime 必须是 JSON 对象。", method_id=method_id, field="runtime")
            arguments = _validate_arguments(method_id, arguments, runtime)
            data_path = payload.get("data_path")
            output_dir = payload.get("output_dir")
            if not isinstance(data_path, str) or not data_path.strip():
                raise EngineError("INVALID_ARGUMENT", "execute 的 data_path 必须是非空字符串。", method_id=method_id, field="data_path")
            if not isinstance(output_dir, str) or not output_dir.strip():
                raise EngineError("INVALID_ARGUMENT", "execute 的 output_dir 必须是非空字符串。", method_id=method_id, field="output_dir")
            expected_fingerprint = payload.get("expected_data_fingerprint")
            if expected_fingerprint is not None and (
                not isinstance(expected_fingerprint, str) or
                not expected_fingerprint.startswith("sha256:") or
                len(expected_fingerprint) != 71 or
                any(char not in "0123456789abcdef" for char in expected_fingerprint[7:])
            ):
                raise EngineError(
                    "INVALID_ARGUMENT",
                    "execute 的 expected_data_fingerprint 必须是有效的 SHA-256 数据指纹。",
                    method_id=method_id,
                    field="expected_data_fingerprint",
                )
            uses_method_preflight = spec.family in {"estimator", "diagnostic"}
            checks_snapshot_fingerprint = expected_fingerprint is not None
            requires_stable_snapshot = uses_method_preflight or checks_snapshot_fingerprint
            snapshot_scope = _execution_snapshot(data_path) if requires_stable_snapshot else nullcontext(data_path)
            with snapshot_scope as execution_data_path:
                if requires_stable_snapshot:
                    execution_preflight = preflight_method(method_id.strip(), execution_data_path, arguments)
                    if expected_fingerprint is not None and execution_preflight.data_fingerprint != expected_fingerprint:
                        raise EngineError(
                            "DATA_FINGERPRINT_MISMATCH",
                            "执行阶段快照的数据内容与 PreparedSpec 绑定的指纹不同；本次没有调用计量方法。",
                            method_id=method_id,
                            details={
                                "expected_data_fingerprint": expected_fingerprint,
                                "actual_data_fingerprint": execution_preflight.data_fingerprint,
                            },
                        )
                    if uses_method_preflight and not execution_preflight.executable:
                        summaries = [
                            issue.summary_zh
                            for issue in execution_preflight.issues[:5]
                            if issue.summary_zh
                        ]
                        primary_issue = next(
                            (issue for issue in execution_preflight.issues if issue.severity == "blocking"),
                            execution_preflight.issues[0] if execution_preflight.issues else None,
                        )
                        error_code = primary_issue.code if primary_issue is not None else "PREFLIGHT_BLOCKED"
                        raise EngineError(
                            error_code,
                            "估计器执行前的 Python preflight 未通过；本次没有调用计量方法。" +
                            ("原因：" + "；".join(summaries) if summaries else ""),
                            method_id=method_id,
                            details={"preflight": execution_preflight.model_dump(mode="json")},
                        )
                execution_payload = {
                    "data_path": execution_data_path,
                    "output_dir": output_dir,
                    "arguments": arguments,
                }
                if emit_progress is not None:
                    emit_progress({"label_zh": f"正在执行 {method_id}", "status": "running"})
                # 方法依赖按调用懒加载。健康检查、目录搜索和提示词装配不应因为
                # 本机尚未安装科学计算依赖而整体失效；算法入口由 Registry 统一绑定。
                method_result = spec.handler(execution_payload)
            try:
                # 数据变换/导出把 Harness 注入的 outputPath 作为阶段目标；它可以位于本次
                # 方法临时 output_dir 外，但只有这个精确 runtime 路径获得兼容许可。
                allowed_runtime_paths = None
                runtime_output_path = arguments.get("outputPath")
                if method_id in {"data_import", "data_preprocess"} and isinstance(runtime_output_path, str):
                    allowed_runtime_paths = {runtime_output_path}
                validate_method_payload(method_id, method_result, output_dir, allowed_runtime_paths)
                artifact_entries = [
                    {"kind": kind, "path": method_result[field_name]}
                    for field_name, kind in (
                        ("resultPath", "result"),
                        ("coefficientsPath", "coefficients"),
                        ("testsPath", "tests"),
                        ("propensityScoresPath", "propensity_scores"),
                        ("plotPath", "plot"),
                        ("dataPath", "data"),
                        ("schemaPath", "schema"),
                        ("output_path", "output"),
                        ("scoresPath", "scores"),
                        ("weightsPath", "weights"),
                        ("diagnostics_path", "diagnostics"),
                        ("profilePath", "profile"),
                        ("recommendationPath", "recommendation"),
                    )
                    if method_result.get(field_name)
                ]
                envelope = CapabilityResult(
                    method_id=method_id,
                    schema_version=REGISTRY_VERSION,
                    success=True,
                    payload=method_result,
                    diagnostics={"warnings": method_result.get("warnings", [])},
                    artifacts=[
                        *artifact_entries,
                        *method_result.get("artifacts", []),
                    ],
                    warnings=method_result.get("warnings", []),
                )
            except (ValidationError, OutputContractError) as error:
                if isinstance(error, OutputContractError):
                    schema_errors = error.issues
                else:
                    schema_errors = [
                        {
                            "field": ".".join(str(part) for part in issue.get("loc", ())),
                            "code": issue.get("type", "invalid_output"),
                        }
                        for issue in error.errors(include_input=False)
                    ]
                raise EngineError(
                    "METHOD_OUTPUT_INVALID",
                    "计量方法返回结果未通过引擎输出契约校验，本次不会标记为成功。",
                    method_id=method_id,
                    details={"schemaErrors": schema_errors},
                ) from error
            result = _success(request_id, {
                **envelope.model_dump(mode="json"),
            }, protocol_version)
            if emit_progress is not None:
                emit_progress({"label_zh": f"已完成 {method_id}", "status": "completed"})
            return result
        raise EngineError("OPERATION_NOT_FOUND", f"不支持的引擎操作：{operation}。")
    except Exception as error:
        return _failure(request_id, classify_exception(error, method_id=payload.get("method_id") if isinstance(payload.get("method_id"), str) else None), protocol_version)


def _write_jsonl(payload: dict[str, Any]) -> None:
    safe_payload = _json_safe(payload)
    line = json.dumps(safe_payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n"
    try:
        sys.stdout.write(line)
    except UnicodeEncodeError:
        line = json.dumps(safe_payload, ensure_ascii=True, separators=(",", ":"), allow_nan=False) + "\n"
        sys.stdout.write(line)
    sys.stdout.flush()


def run_jsonl() -> None:
    sequence_by_request: dict[str, int] = {}
    for line in sys.stdin:
        if not line.strip():
            continue
        request_id = ""
        try:
            try:
                request = json.loads(line, parse_constant=_reject_nonfinite, parse_float=_parse_finite_float)
            except (ValueError, OverflowError) as error:
                raise EngineError("INVALID_JSON", f"JSON 请求格式无效：{error}") from error
            if not isinstance(request, dict):
                raise EngineError("INVALID_REQUEST", "每行请求必须是 JSON 对象。")
            raw_request_id = request.get("request_id", "")
            if isinstance(raw_request_id, str):
                request_id = "" if _has_surrogate(raw_request_id) else raw_request_id
            else:
                request_id = str(raw_request_id)
            _reject_surrogates(request)

            def emit_progress(event: dict[str, Any]) -> None:
                if request.get("protocol_version") != PROTOCOL_VERSION or request.get("stream_progress") is not True:
                    return
                sequence_by_request[request_id] = sequence_by_request.get(request_id, 0) + 1
                frame = {
                    "protocol_version": PROTOCOL_VERSION,
                    "request_id": request_id,
                    "type": "progress",
                    "sequence": sequence_by_request[request_id],
                    "event": _json_safe(event),
                }
                _write_jsonl(frame)

            response = handle_request(request, emit_progress=emit_progress)
        except Exception as error:
            response = _failure(request_id, classify_exception(error), PROTOCOL_VERSION)
        _write_jsonl(response)
