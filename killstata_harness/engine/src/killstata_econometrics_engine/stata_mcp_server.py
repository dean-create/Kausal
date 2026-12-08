"""Kausal 零第三方依赖 Stdio MCP 服务（纯标准库 NDJSON JSON-RPC 2.0）。"""

from __future__ import annotations

from typing import Any

from killstata_econometrics_engine.ndjson_mcp_base import (
    DEFAULT_PROTOCOL_VERSION as DEFAULT_PROTOCOL_VERSION,
    NdjsonMcpServerBase,
    _jsonrpc_error as _jsonrpc_error,
    _jsonrpc_result as _jsonrpc_result,
    _optional_bool,
    _optional_enum,
    _optional_int,
    _optional_str,
    _protect_stdio as _protect_stdio,
    _require_str,
    run_stdio_server,
)
from killstata_econometrics_engine.stata_bridge import StataBridge, enforce_command_policy

SERVER_NAME = "kausal-stata"
SERVER_VERSION = "0.2.6"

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


class StataMcpServer(NdjsonMcpServerBase):
    """纯标准库 NDJSON JSON-RPC 2.0 MCP 服务实现。"""

    server_name = SERVER_NAME
    server_version = SERVER_VERSION
    server_instructions = SERVER_INSTRUCTIONS
    tools = TOOLS
    tool_names = TOOL_NAMES

    def __init__(self, bridge: StataBridge | None = None) -> None:
        enforce_command_policy()
        self._bridge = bridge

    def _get_bridge(self) -> StataBridge:
        if self._bridge is None:
            self._bridge = StataBridge()
        return self._bridge

    def _dispatch_tool(self, tool_name: str, arguments: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        bridge = self._get_bridge()
        if tool_name == "stata_info":
            return bridge.stata_info(), False
        if tool_name == "stata_inspect_data":
            payload = bridge.stata_inspect_data(
                path=_require_str(arguments, "path"),
                max_vars=_optional_int(arguments, "max_vars", 200, min_value=1, max_value=1000),
                include_value_labels=_optional_bool(arguments, "include_value_labels", True),
            )
            return payload, payload.get("ok") is False
        if tool_name == "stata_lint_do":
            payload = bridge.stata_lint_do(
                code=_optional_str(arguments, "code"),
                do_file=_optional_str(arguments, "do_file"),
            )
            return payload, payload.get("ok") is False
        if tool_name == "stata_get_artifact":
            payload = bridge.stata_get_artifact(
                ref=_require_str(arguments, "ref"),
                start_line=_optional_int(arguments, "start_line", 1),
                max_lines=_optional_int(arguments, "max_lines", 100, min_value=1, max_value=1000),
                row_start=_optional_int(arguments, "row_start", 0, min_value=0),
                max_rows=_optional_int(arguments, "max_rows", 50, min_value=1, max_value=500),
            )
            return payload, payload.get("ok") is False
        if tool_name == "stata_sessions":
            payload = bridge.stata_sessions()
            return payload, payload.get("ok") is False
        if tool_name == "stata_run":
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
            return payload, payload.get("ok") is False
        raise ValueError(f"Unknown tool: {tool_name!r}")


def main() -> int:
    return run_stdio_server(StataMcpServer)


if __name__ == "__main__":
    raise SystemExit(main())
