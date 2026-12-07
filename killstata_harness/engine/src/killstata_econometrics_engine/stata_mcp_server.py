"""Kausal 零第三方依赖 Stdio MCP 服务（纯标准库 NDJSON JSON-RPC 2.0）。"""

from __future__ import annotations

import json
import os
import sys
import traceback
from typing import Any, TextIO

from killstata_econometrics_engine.stata_bridge import StataBridge, enforce_command_policy

SERVER_NAME = "kausal-stata"
SERVER_VERSION = "0.2.6"
DEFAULT_PROTOCOL_VERSION = "2025-03-26"

SERVER_INSTRUCTIONS = (
    "Kausal built-in Stata MCP server. Default research workflows still use Python reproducible "
    "scripts; use these tools when the user explicitly requests Stata execution, .do file runs, "
    "or Python-vs-Stata parity checks. Original workspace inputs are strictly read-only; write "
    "all outputs and graphs under workspace outputs/stata/."
)


def _tool_definitions() -> list[dict[str, Any]]:
    """返回精确 6 个工具的 MCP Schema 与 annotations 定义。"""
    return [
        {
            "name": "stata_info",
            "title": "Probe Local Stata Installation",
            "description": (
                "Read-only check of local Stata availability, version, edition, backend "
                "(pystata/console), and workspace guard configuration without starting Stata."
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
            "name": "stata_inspect_data",
            "title": "Inspect Stata .dta Dataset Metadata",
            "description": (
                "Read-only inspection of a .dta dataset inside workspace inputs, outputs, or "
                "sourceDir: returns variable names, storage types, labels, value labels, and "
                "observation count without starting Stata."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path to a .dta file inside the workspace.",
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
                        "description": "Whether to include value label lookup tables.",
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
            "name": "stata_lint_do",
            "title": "Static Lint & Policy Check Stata Code",
            "description": (
                "Read-only static analysis of inline Stata code or a workspace .do file: "
                "checks syntax issues, OS-escape/delete policy violations, read-only input "
                "overwrite attempts, and `log close _all` hazards without starting Stata."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": {
                        "type": "string",
                        "description": "Inline Stata code to lint.",
                    },
                    "do_file": {
                        "type": "string",
                        "description": "Path to a .do file inside workspace inputs/outputs/sourceDir.",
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
            "name": "stata_get_artifact",
            "title": "Fetch Cached Stata Log, Matrix, or Graph Artifact",
            "description": (
                "Read-only paginated retrieval of cached artifacts referenced by `log://`, "
                "`matrix://`, or `graph://` URIs returned from `stata_run`."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ref": {
                        "type": "string",
                        "description": "Artifact reference URI (log://..., matrix://..., or graph://...).",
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
                    "row_start": {
                        "type": "integer",
                        "minimum": 0,
                        "default": 0,
                        "description": "0-based start row for matrix:// refs.",
                    },
                    "max_rows": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "default": 50,
                        "description": "Maximum rows to return for matrix:// refs.",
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
            "name": "stata_sessions",
            "title": "List Active Stata Sessions",
            "description": (
                "Read-only listing of currently active Stata sessions/frames without spawning "
                "a new Stata process."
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
            "name": "stata_run",
            "title": "Run Stata Code or .do File",
            "description": (
                "Execute Stata code or a workspace .do file under Kausal command-safety and "
                "read-only input protection. Returns structured r()/e()/estimation results, "
                "bounded log summary with ref, and PNG graph exports under outputs/stata/graphs/."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": {
                        "type": "string",
                        "description": "Inline Stata commands to run.",
                    },
                    "do_file": {
                        "type": "string",
                        "description": "Path to a .do file inside workspace inputs/outputs/sourceDir.",
                    },
                    "session_id": {
                        "type": "string",
                        "default": "main",
                        "description": "Stata session identifier (alphanumeric, _, -).",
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
                    "include_results": {
                        "type": "string",
                        "enum": ["none", "scalars", "full"],
                        "default": "scalars",
                        "description": "Detail level for r()/e() returns.",
                    },
                    "include_estimation": {
                        "type": "string",
                        "enum": ["none", "summary", "full"],
                        "default": "full",
                        "description": "Detail level for typed estimation coefficient table.",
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


def _optional_enum(args: dict[str, Any], key: str, default: str, allowed: frozenset[str]) -> str:
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if not isinstance(val, str) or val not in allowed:
        raise ValueError(f"Argument `{key}` must be one of {sorted(allowed)}")
    return val


class StataMcpServer:
    """纯标准库 NDJSON JSON-RPC 2.0 MCP 服务实现。"""

    def __init__(self, bridge: StataBridge | None = None) -> None:
        enforce_command_policy()
        self._bridge = bridge

    def _get_bridge(self) -> StataBridge:
        if self._bridge is None:
            self._bridge = StataBridge()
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
            if tool_name == "stata_info":
                payload = bridge.stata_info()
                is_error = False
            elif tool_name == "stata_inspect_data":
                payload = bridge.stata_inspect_data(
                    path=_require_str(arguments, "path"),
                    max_vars=_optional_int(arguments, "max_vars", 200, min_value=1, max_value=1000),
                    include_value_labels=_optional_bool(arguments, "include_value_labels", True),
                )
                is_error = payload.get("ok") is False
            elif tool_name == "stata_lint_do":
                payload = bridge.stata_lint_do(
                    code=_optional_str(arguments, "code"),
                    do_file=_optional_str(arguments, "do_file"),
                )
                is_error = payload.get("ok") is False
            elif tool_name == "stata_get_artifact":
                payload = bridge.stata_get_artifact(
                    ref=_require_str(arguments, "ref"),
                    start_line=_optional_int(arguments, "start_line", 1),
                    max_lines=_optional_int(arguments, "max_lines", 100, min_value=1, max_value=1000),
                    row_start=_optional_int(arguments, "row_start", 0, min_value=0),
                    max_rows=_optional_int(arguments, "max_rows", 50, min_value=1, max_value=500),
                )
                is_error = payload.get("ok") is False
            elif tool_name == "stata_sessions":
                payload = bridge.stata_sessions()
                is_error = payload.get("ok") is False
            elif tool_name == "stata_run":
                session_id = _optional_str(arguments, "session_id", "main")
                assert session_id is not None
                payload = bridge.stata_run(
                    code=_optional_str(arguments, "code"),
                    do_file=_optional_str(arguments, "do_file"),
                    session_id=session_id,
                    timeout_ms=_optional_int(
                        arguments, "timeout_ms", 300_000, min_value=1000, max_value=1_800_000
                    ),
                    working_dir=_optional_str(arguments, "working_dir"),
                    include_full_log=_optional_bool(arguments, "include_full_log", False),
                    include_results=_optional_enum(
                        arguments, "include_results", "scalars", frozenset({"none", "scalars", "full"})
                    ),
                    include_estimation=_optional_enum(
                        arguments, "include_estimation", "full", frozenset({"none", "summary", "full"})
                    ),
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
        server = StataMcpServer()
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
