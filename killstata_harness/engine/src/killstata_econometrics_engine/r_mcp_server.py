"""Kausal 零第三方依赖内置 R (Rscript) Stdio MCP 服务（纯标准库 NDJSON JSON-RPC 2.0）。"""

from __future__ import annotations

import json
import os
import sys
import traceback
from typing import Any, TextIO

from killstata_econometrics_engine.r_bridge import RBridge

SERVER_NAME = "kausal-r"
SERVER_VERSION = "0.2.6"
DEFAULT_PROTOCOL_VERSION = "2025-03-26"

SERVER_INSTRUCTIONS = (
    "Kausal built-in R (Rscript) MCP server. Default research workflows still use Python reproducible "
    "scripts; use these tools when the user explicitly requests R execution, .R script runs, "
    "R econometrics packages (e.g., fixest/did/rdrobust/lavaan), or Python-vs-R parity checks. "
    "Original workspace inputs are strictly read-only; write all outputs and graphs under workspace outputs/r/."
)


def _tool_definitions() -> list[dict[str, Any]]:
    """返回精确 6 个工具的 MCP Schema 与 annotations 定义。"""
    return [
        {
            "name": "r_info",
            "title": "Probe Local R Installation",
            "description": (
                "Read-only check of local R (Rscript) availability, version, executable path, "
                "and workspace guard configuration."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": True,
                "destructiveHint": False,
                "idempotentHint": True,
                "openWorldHint": False,
            },
        },
        {
            "name": "r_inspect_data",
            "title": "Inspect Workspace Dataset Metadata for R",
            "description": (
                "Read-only inspection of a .csv, .tsv, .dta, .rds, .RData, or .rda dataset inside "
                "workspace inputs, outputs, or sourceDir: returns variable names, types, labels, "
                "and observation counts."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path to a dataset file inside the workspace.",
                    },
                    "max_vars": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1000,
                        "default": 200,
                        "description": "Maximum number of variables to return.",
                    },
                    "include_value_labels": {
                        "type": "boolean",
                        "default": True,
                        "description": "Whether to include value label tables (for .dta files).",
                    },
                },
                "required": ["path"],
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": True,
                "destructiveHint": False,
                "idempotentHint": True,
                "openWorldHint": False,
            },
        },
        {
            "name": "r_lint_script",
            "title": "Static Lint & Policy Check R Script",
            "description": (
                "Read-only static analysis of inline R code or a workspace .R file with real line "
                "numbers: checks delimiter/string syntax issues, OS-escape/delete/install policy "
                "violations, and read-only input overwrite attempts without starting R."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": {
                        "type": "string",
                        "description": "Inline R code to lint.",
                    },
                    "r_file": {
                        "type": "string",
                        "description": "Path to a .R script inside workspace inputs/outputs/sourceDir.",
                    },
                },
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": True,
                "destructiveHint": False,
                "idempotentHint": True,
                "openWorldHint": False,
            },
        },
        {
            "name": "r_get_artifact",
            "title": "Fetch Cached R Log or Graph Artifact",
            "description": (
                "Read-only paginated retrieval of cached artifacts referenced by `log://` or "
                "`graph://` URIs returned from `r_run`."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ref": {
                        "type": "string",
                        "description": "Artifact reference URI (log://... or graph://...).",
                    },
                    "start_line": {
                        "type": "integer",
                        "default": 1,
                        "description": "1-based start line (or negative for last N lines) for log:// refs.",
                    },
                    "max_lines": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1000,
                        "default": 100,
                        "description": "Maximum lines to return for log:// refs.",
                    },
                },
                "required": ["ref"],
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": True,
                "destructiveHint": False,
                "idempotentHint": True,
                "openWorldHint": False,
            },
        },
        {
            "name": "r_packages",
            "title": "List Installed R Packages",
            "description": (
                "Read-only query of installed R econometrics/data packages and versions in the "
                "local R environment."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "packages": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Optional list of specific R package names to check.",
                    },
                },
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": True,
                "destructiveHint": False,
                "idempotentHint": True,
                "openWorldHint": False,
            },
        },
        {
            "name": "r_run",
            "title": "Run R Code or .R Script",
            "description": (
                "Execute R code or a workspace .R file in a clean stateless `Rscript --vanilla` "
                "process under Kausal command-safety and read-only input protection. Automatically "
                "captures PNG plots under outputs/r/graphs/ and extracts regression model summaries."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": {
                        "type": "string",
                        "description": "Inline R code to execute.",
                    },
                    "r_file": {
                        "type": "string",
                        "description": "Path to a .R file inside workspace inputs/outputs/sourceDir.",
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "minimum": 1000,
                        "maximum": 1800000,
                        "default": 300000,
                        "description": "Execution timeout in milliseconds.",
                    },
                    "working_dir": {
                        "type": "string",
                        "description": "Optional working directory inside workspace (defaults to outputs).",
                    },
                    "include_full_log": {
                        "type": "boolean",
                        "default": False,
                        "description": "Whether to inline the entire log instead of head/tail + ref.",
                    },
                },
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": False,
                "destructiveHint": False,
                "idempotentHint": False,
                "openWorldHint": False,
            },
        },
    ]


TOOLS: list[dict[str, Any]] = _tool_definitions()
TOOL_NAMES: frozenset[str] = frozenset(t["name"] for t in TOOLS)


def _jsonrpc_result(req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _jsonrpc_error(req_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": req_id, "error": err}


def _require_str(args: dict[str, Any], key: str) -> str:
    if key not in args:
        raise ValueError(f"Missing required argument: {key}")
    val = args[key]
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"Argument `{key}` must be a non-empty string")
    return val


def _optional_str(args: dict[str, Any], key: str, default: str | None = None) -> str | None:
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if not isinstance(val, str):
        raise ValueError(f"Argument `{key}` must be a string")
    return val


def _optional_int(
    args: dict[str, Any],
    key: str,
    default: int,
    *,
    min_value: int | None = None,
    max_value: int | None = None,
) -> int:
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise ValueError(f"Argument `{key}` must be an integer")
    if min_value is not None and val < min_value:
        raise ValueError(f"Argument `{key}` must be >= {min_value}")
    if max_value is not None and val > max_value:
        raise ValueError(f"Argument `{key}` must be <= {max_value}")
    return val


def _optional_bool(args: dict[str, Any], key: str, default: bool) -> bool:
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if not isinstance(val, bool):
        raise ValueError(f"Argument `{key}` must be a boolean")
    return val


def _optional_str_list(args: dict[str, Any], key: str) -> list[str] | None:
    if key not in args or args[key] is None:
        return None
    val = args[key]
    if not isinstance(val, list) or not all(isinstance(x, str) for x in val):
        raise ValueError(f"Argument `{key}` must be a list of strings")
    return val


class RMcpServer:
    """纯标准库 NDJSON JSON-RPC 2.0 内置 R MCP 服务实现。"""

    def __init__(self, bridge: RBridge | None = None) -> None:
        self._bridge = bridge

    def _get_bridge(self) -> RBridge:
        if self._bridge is None:
            self._bridge = RBridge()
        return self._bridge

    def handle_message(self, message: dict[str, Any]) -> dict[str, Any] | None:
        """处理单条 JSON-RPC 2.0 消息；通知类消息返回 None（不回包）。"""
        if not isinstance(message, dict):
            return _jsonrpc_error(None, -32600, "Invalid Request: expected JSON object")

        has_id = "id" in message
        req_id = message.get("id")
        method = message.get("method")
        params = message.get("params")

        if not isinstance(method, str) or not method:
            if has_id:
                return _jsonrpc_error(req_id, -32600, "Invalid Request: missing method")
            return None

        # 通知（无 id）直接吞掉不回包
        if not has_id:
            return None

        if params is None:
            params = {}
        elif not isinstance(params, dict):
            return _jsonrpc_error(req_id, -32602, "Invalid params: expected object")

        if method == "initialize":
            client_proto = params.get("protocolVersion")
            proto_version = (
                client_proto
                if isinstance(client_proto, str) and client_proto.strip()
                else DEFAULT_PROTOCOL_VERSION
            )
            return _jsonrpc_result(
                req_id,
                {
                    "protocolVersion": proto_version,
                    "capabilities": {
                        "tools": {"listChanged": False},
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION,
                    },
                    "instructions": SERVER_INSTRUCTIONS,
                },
            )

        if method == "ping":
            return _jsonrpc_result(req_id, {})

        if method == "tools/list":
            return _jsonrpc_result(req_id, {"tools": TOOLS})

        if method == "tools/call":
            return self._handle_tool_call(req_id, params)

        if method in {"notifications/initialized", "initialized"}:
            return _jsonrpc_result(req_id, {})

        return _jsonrpc_error(req_id, -32601, f"Method not found: {method}")

    def _handle_tool_call(self, req_id: Any, params: dict[str, Any]) -> dict[str, Any]:
        tool_name = params.get("name")
        arguments = params.get("arguments")
        if not isinstance(tool_name, str) or tool_name not in TOOL_NAMES:
            return _jsonrpc_error(req_id, -32602, f"Unknown tool: {tool_name!r}")
        if arguments is None:
            arguments = {}
        elif not isinstance(arguments, dict):
            return _jsonrpc_error(req_id, -32602, "Tool arguments must be a JSON object")

        bridge = self._get_bridge()
        try:
            if tool_name == "r_info":
                payload = bridge.r_info()
                is_error = False
            elif tool_name == "r_inspect_data":
                payload = bridge.r_inspect_data(
                    path=_require_str(arguments, "path"),
                    max_vars=_optional_int(arguments, "max_vars", 200, min_value=1, max_value=1000),
                    include_value_labels=_optional_bool(arguments, "include_value_labels", True),
                )
                is_error = payload.get("ok") is False
            elif tool_name == "r_lint_script":
                payload = bridge.r_lint_script(
                    code=_optional_str(arguments, "code"),
                    r_file=_optional_str(arguments, "r_file"),
                )
                is_error = payload.get("ok") is False
            elif tool_name == "r_get_artifact":
                payload = bridge.r_get_artifact(
                    ref=_require_str(arguments, "ref"),
                    start_line=_optional_int(arguments, "start_line", 1),
                    max_lines=_optional_int(arguments, "max_lines", 100, min_value=1, max_value=1000),
                )
                is_error = payload.get("ok") is False
            elif tool_name == "r_packages":
                payload = bridge.r_packages(
                    packages=_optional_str_list(arguments, "packages"),
                )
                is_error = payload.get("ok") is False
            elif tool_name == "r_run":
                payload = bridge.r_run(
                    code=_optional_str(arguments, "code"),
                    r_file=_optional_str(arguments, "r_file"),
                    timeout_ms=_optional_int(
                        arguments, "timeout_ms", 300_000, min_value=1000, max_value=1_800_000
                    ),
                    working_dir=_optional_str(arguments, "working_dir"),
                    include_full_log=_optional_bool(arguments, "include_full_log", False),
                )
                is_error = payload.get("ok") is False
            else:
                return _jsonrpc_error(req_id, -32602, f"Unknown tool: {tool_name!r}")
        except (TypeError, ValueError) as exc:
            return _jsonrpc_error(req_id, -32602, f"Invalid arguments for {tool_name}: {exc}")
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            return _jsonrpc_error(req_id, -32603, f"Internal error in {tool_name}: {exc}")

        return _jsonrpc_result(
            req_id,
            {
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(payload, ensure_ascii=False),
                    }
                ],
                "structuredContent": payload,
                "isError": is_error,
            },
        )

    def serve_streams(self, in_stream: TextIO, out_stream: TextIO) -> int:
        """循环读取 NDJSON 请求并写出响应行，直到 stdin EOF。"""
        while True:
            line = in_stream.readline()
            if not line:
                break
            stripped = line.strip()
            if not stripped:
                continue
            try:
                msg = json.loads(stripped)
            except json.JSONDecodeError as exc:
                resp = _jsonrpc_error(None, -32700, f"Parse error: {exc}")
                out_stream.write(json.dumps(resp, ensure_ascii=False) + "\n")
                out_stream.flush()
                continue

            resp = self.handle_message(msg)
            if resp is not None:
                out_stream.write(json.dumps(resp, ensure_ascii=False) + "\n")
                out_stream.flush()
        return 0


def _protect_stdio() -> tuple[TextIO, TextIO]:
    """复制原始 fd 0/1 作为协议专用通道，并将 fd 1 与 sys.stdout 重定向到 stderr 防污染。"""
    saved_in_fd = os.dup(0)
    saved_out_fd = os.dup(1)
    try:
        os.dup2(2, 1)
    except OSError:
        pass
    sys.stdout = sys.stderr
    proto_in = os.fdopen(saved_in_fd, "r", encoding="utf-8", buffering=1)
    proto_out = os.fdopen(saved_out_fd, "w", encoding="utf-8", buffering=1)
    return proto_in, proto_out


def main() -> int:
    proto_in, proto_out = _protect_stdio()
    try:
        server = RMcpServer()
        return server.serve_streams(proto_in, proto_out)
    finally:
        try:
            proto_out.flush()
            proto_out.close()
        except OSError:
            pass
        try:
            proto_in.close()
        except OSError:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
