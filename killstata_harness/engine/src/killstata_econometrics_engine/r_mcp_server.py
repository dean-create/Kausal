"""Kausal 零第三方依赖内置 R (Rscript) Stdio MCP 服务（纯标准库 NDJSON JSON-RPC 2.0）。"""

from __future__ import annotations

from typing import Any

from killstata_econometrics_engine.ndjson_mcp_base import (
    DEFAULT_PROTOCOL_VERSION as DEFAULT_PROTOCOL_VERSION,
    NdjsonMcpServerBase,
    _jsonrpc_error as _jsonrpc_error,
    _jsonrpc_result as _jsonrpc_result,
    _optional_bool,
    _optional_int,
    _optional_str,
    _optional_str_list,
    _protect_stdio as _protect_stdio,
    _require_str,
    run_stdio_server,
)
from killstata_econometrics_engine.r_bridge import RBridge

SERVER_NAME = "kausal-r"
SERVER_VERSION = "0.2.6"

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


class RMcpServer(NdjsonMcpServerBase):
    """纯标准库 NDJSON JSON-RPC 2.0 内置 R MCP 服务实现。"""

    server_name = SERVER_NAME
    server_version = SERVER_VERSION
    server_instructions = SERVER_INSTRUCTIONS
    tools = TOOLS
    tool_names = TOOL_NAMES

    def __init__(self, bridge: RBridge | None = None) -> None:
        self._bridge = bridge

    def _get_bridge(self) -> RBridge:
        if self._bridge is None:
            self._bridge = RBridge()
        return self._bridge

    def _dispatch_tool(self, tool_name: str, arguments: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        bridge = self._get_bridge()
        if tool_name == "r_info":
            return bridge.r_info(), False
        if tool_name == "r_inspect_data":
            payload = bridge.r_inspect_data(
                path=_require_str(arguments, "path"),
                max_vars=_optional_int(arguments, "max_vars", 200, min_value=1, max_value=1000),
                include_value_labels=_optional_bool(arguments, "include_value_labels", True),
            )
            return payload, payload.get("ok") is False
        if tool_name == "r_lint_script":
            payload = bridge.r_lint_script(
                code=_optional_str(arguments, "code"),
                r_file=_optional_str(arguments, "r_file"),
            )
            return payload, payload.get("ok") is False
        if tool_name == "r_get_artifact":
            payload = bridge.r_get_artifact(
                ref=_require_str(arguments, "ref"),
                start_line=_optional_int(arguments, "start_line", 1),
                max_lines=_optional_int(arguments, "max_lines", 100, min_value=1, max_value=1000),
            )
            return payload, payload.get("ok") is False
        if tool_name == "r_packages":
            payload = bridge.r_packages(
                packages=_optional_str_list(arguments, "packages"),
            )
            return payload, payload.get("ok") is False
        if tool_name == "r_run":
            payload = bridge.r_run(
                code=_optional_str(arguments, "code"),
                r_file=_optional_str(arguments, "r_file"),
                timeout_ms=_optional_int(
                    arguments, "timeout_ms", 300_000, min_value=1000, max_value=1_800_000
                ),
                working_dir=_optional_str(arguments, "working_dir"),
                include_full_log=_optional_bool(arguments, "include_full_log", False),
            )
            return payload, payload.get("ok") is False
        raise ValueError(f"Unknown tool: {tool_name!r}")


def main() -> int:
    return run_stdio_server(RMcpServer)


if __name__ == "__main__":
    raise SystemExit(main())
