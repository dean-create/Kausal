"""Kausal 纯标准库 NDJSON JSON-RPC 2.0 MCP 服务共享基类与参数校验工具。"""

from __future__ import annotations

import json
import os
import sys
import traceback
from typing import Any, Callable, TextIO

DEFAULT_PROTOCOL_VERSION = "2025-03-26"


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


def _optional_enum(args: dict[str, Any], key: str, default: str, allowed: frozenset[str]) -> str:
    if key not in args or args[key] is None:
        return default
    val = args[key]
    if not isinstance(val, str) or val not in allowed:
        raise ValueError(f"Argument `{key}` must be one of {sorted(allowed)}")
    return val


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


class NdjsonMcpServerBase:
    """纯标准库 NDJSON JSON-RPC 2.0 MCP 服务共享框架。"""

    server_name: str = ""
    server_version: str = "0.2.6"
    server_instructions: str = ""
    tools: list[dict[str, Any]] = []
    tool_names: frozenset[str] = frozenset()

    def _dispatch_tool(self, tool_name: str, arguments: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        raise NotImplementedError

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
                        "name": self.server_name,
                        "version": self.server_version,
                    },
                    "instructions": self.server_instructions,
                },
            )

        if method == "ping":
            return _jsonrpc_result(req_id, {})

        if method == "tools/list":
            return _jsonrpc_result(req_id, {"tools": self.tools})

        if method == "tools/call":
            return self._handle_tool_call(req_id, params)

        if method in {"notifications/initialized", "initialized"}:
            return _jsonrpc_result(req_id, {})

        return _jsonrpc_error(req_id, -32601, f"Method not found: {method}")

    def _handle_tool_call(self, req_id: Any, params: dict[str, Any]) -> dict[str, Any]:
        tool_name = params.get("name")
        arguments = params.get("arguments")
        if not isinstance(tool_name, str) or tool_name not in self.tool_names:
            return _jsonrpc_error(req_id, -32602, f"Unknown tool: {tool_name!r}")
        if arguments is None:
            arguments = {}
        elif not isinstance(arguments, dict):
            return _jsonrpc_error(req_id, -32602, "Tool arguments must be a JSON object")

        try:
            payload, is_error = self._dispatch_tool(tool_name, arguments)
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


def run_stdio_server(server_factory: Callable[[], NdjsonMcpServerBase]) -> int:
    """以保护后的 stdio 通道启动指定 NDJSON MCP 服务。"""
    proto_in, proto_out = _protect_stdio()
    try:
        server = server_factory()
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
