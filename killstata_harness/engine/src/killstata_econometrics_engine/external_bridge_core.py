"""Kausal 外部语言桥接（R / Stata）共享安全内核、路径校验与产物缓存。"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import posixpath
import re
import sys
import threading
import time
from typing import Any, Callable
import uuid

ENV_WORKSPACE_INPUTS = "KAUSAL_WORKSPACE_INPUTS"
ENV_WORKSPACE_OUTPUTS = "KAUSAL_WORKSPACE_OUTPUTS"
ENV_WORKSPACE_SOURCE_DIR = "KAUSAL_WORKSPACE_SOURCE_DIR"

POLICY_RC = -4
ARTIFACT_NOT_FOUND_RC = -11
INVALID_REQUEST_RC = -12

_ILLEGAL_PATH_CHARS_RE = re.compile(r"[\r\n\0]")
_WIN_DRIVE_RE = re.compile(r"^([A-Za-z]):[\\/](.*)$")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _now_epoch_ms() -> int:
    return int(time.time() * 1000)


def validate_tool_path(raw_path: str, *, label: str, detail: str = "CR, LF, or NUL characters") -> str:
    """校验用户传入的外部工具可执行路径不含控制字符。"""
    if not isinstance(raw_path, str):
        raise ValueError(f"{label} must be a string")
    if _ILLEGAL_PATH_CHARS_RE.search(raw_path):
        raise ValueError(f"{label} must not contain {detail}")
    cleaned = raw_path.strip().strip('"').strip("'")
    if not cleaned:
        raise ValueError(f"{label} must not be empty")
    return cleaned


def to_posix_path(path: str | Path) -> str:
    """统一将路径转换为跨平台安全的正斜杠格式。"""
    return str(path).replace("\\", "/")


def _strip_basic_quotes(raw: str) -> str:
    val = raw.strip()
    if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
        return val[1:-1]
    return val


def _to_canonical_posix(
    raw_path: str,
    base_dir: str | None = None,
    *,
    strip_quotes: Callable[[str], str] = _strip_basic_quotes,
) -> tuple[str, bool]:
    """将 POSIX 或 Windows 路径归一化为规范正斜杠路径，返回 ``(canonical_path, case_insensitive)``。"""
    cleaned = strip_quotes(raw_path)
    if not cleaned:
        return "", False

    win_m = _WIN_DRIVE_RE.match(cleaned)
    if win_m:
        drive = win_m.group(1).lower()
        rest = win_m.group(2).replace("\\", "/")
        norm = posixpath.normpath("/" + rest)
        return f"{drive}:{norm}", True

    if cleaned.startswith("\\\\") or cleaned.startswith("//"):
        norm = posixpath.normpath(cleaned.replace("\\", "/"))
        return norm.lower(), True

    if cleaned.startswith("/") or (os.name != "nt" and cleaned.startswith("~")):
        expanded = os.path.expanduser(cleaned) if cleaned.startswith("~") else cleaned
        try:
            resolved = str(Path(expanded).resolve(strict=False))
        except OSError:
            resolved = posixpath.normpath(expanded)
        return resolved.replace("\\", "/"), False

    if base_dir:
        base_clean = base_dir.strip()
        base_win = _WIN_DRIVE_RE.match(base_clean)
        if base_win:
            drive = base_win.group(1).lower()
            base_rest = base_win.group(2).replace("\\", "/")
            joined = posixpath.normpath(posixpath.join("/" + base_rest, cleaned.replace("\\", "/")))
            return f"{drive}:{joined}", True
        try:
            base_resolved = Path(base_clean).resolve(strict=False)
            resolved_joined = (base_resolved / cleaned.replace("\\", "/")).resolve(strict=False)
            return str(resolved_joined).replace("\\", "/"), os.name == "nt"
        except OSError:
            norm_joined = posixpath.normpath(
                posixpath.join(base_clean.replace("\\", "/"), cleaned.replace("\\", "/"))
            )
            return norm_joined, os.name == "nt"

    norm = posixpath.normpath(cleaned.replace("\\", "/"))
    return norm, os.name == "nt"


def _is_within_dir(
    target_raw: str,
    root_raw: str,
    base_dir: str | None = None,
    *,
    strip_quotes: Callable[[str], str] = _strip_basic_quotes,
) -> bool:
    """判断 target_raw（相对/绝对/Windows/symlink 路径）是否落在 root_raw 目录内。"""
    if not target_raw or not root_raw:
        return False
    target_norm, t_ci = _to_canonical_posix(target_raw, base_dir=base_dir, strip_quotes=strip_quotes)
    root_norm, r_ci = _to_canonical_posix(root_raw, base_dir=None, strip_quotes=strip_quotes)
    if not target_norm or not root_norm:
        return False
    ci = t_ci or r_ci
    t_cmp = target_norm.lower() if ci else target_norm
    r_cmp = root_norm.lower().rstrip("/") if ci else root_norm.rstrip("/")
    if not r_cmp:
        return False
    return t_cmp == r_cmp or t_cmp.startswith(r_cmp + "/")


def has_symlink_ancestor(path: Path, *, stop_at: Path | None = None) -> bool:
    """检查目标路径或其祖先目录（到 stop_at 为止）中是否包含符号链接。"""
    stop_resolved = stop_at.resolve(strict=False) if stop_at is not None else None
    cur = path
    visited: set[str] = set()
    while True:
        key = str(cur)
        if key in visited:
            break
        visited.add(key)
        try:
            if cur.is_symlink():
                return True
        except OSError:
            return True
        if stop_resolved is not None:
            try:
                if cur.resolve(strict=False) == stop_resolved:
                    break
            except OSError:
                pass
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return False


def resolve_workspace_file(
    raw_path: str,
    *,
    effective_base: str,
    allowed_dirs: list[str],
    candidate_bases: list[str],
    strip_quotes: Callable[[str], str] = _strip_basic_quotes,
) -> tuple[Path | None, str | None]:
    """校验路径合法且位于允许的工作区目录内。返回 ``(resolved_path, error_message)``。"""
    if not isinstance(raw_path, str) or not raw_path.strip():
        return None, "File path must be a non-empty string."
    if _ILLEGAL_PATH_CHARS_RE.search(raw_path):
        return None, "File path contains illegal control characters."
    cleaned = strip_quotes(raw_path)

    chosen_base = effective_base
    if not Path(cleaned).is_absolute() and not _WIN_DRIVE_RE.match(cleaned):
        for b in candidate_bases:
            if (Path(b) / cleaned.replace("\\", "/")).exists():
                chosen_base = b
                break

    if allowed_dirs:
        if not any(
            _is_within_dir(cleaned, root, base_dir=chosen_base, strip_quotes=strip_quotes)
            for root in allowed_dirs
        ):
            return (
                None,
                f"Path {raw_path!r} is outside allowed workspace directories "
                "(KAUSAL_WORKSPACE_INPUTS / KAUSAL_WORKSPACE_OUTPUTS / KAUSAL_WORKSPACE_SOURCE_DIR).",
            )

    if _WIN_DRIVE_RE.match(cleaned):
        return Path(cleaned), None
    p = Path(cleaned)
    if not p.is_absolute():
        p = Path(chosen_base) / cleaned.replace("\\", "/")
    try:
        return p.resolve(strict=False), None
    except OSError:
        return p, None


@dataclass(frozen=True)
class GuardViolation:
    rule: str
    command: str
    line_number: int
    line_text: str
    target_path: str | None
    reason: str


class ArtifactStore:
    """线程安全的进程内产物缓存。"""

    def __init__(self, max_entries: int = 128) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, Any]] = {}
        self._order: list[str] = []
        self._max_entries = max_entries

    def put(self, ref: str, payload: dict[str, Any]) -> None:
        with self._lock:
            if ref in self._entries:
                self._order.remove(ref)
            self._entries[ref] = payload
            self._order.append(ref)
            while len(self._order) > self._max_entries:
                evict = self._order.pop(0)
                self._entries.pop(evict, None)

    def get(self, ref: str) -> dict[str, Any] | None:
        with self._lock:
            val = self._entries.get(ref)
            return dict(val) if val is not None else None


def bridge_error(
    kind: str, rc: int, message: str, *, suggestions: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    """构造轻量非执行工具的统一错误返回结构。"""
    return {"ok": False, "error": {"kind": kind, "rc": rc, "rc_label": kind, "message": message, "suggestions": list(suggestions) if suggestions else []}}


def guard_violation_to_dict(v: GuardViolation) -> dict[str, Any]:
    """将 GuardViolation 序列化为统一告警字典。"""
    return {"rule": v.rule, "command": v.command, "line": v.line_number, "line_text": v.line_text, "target_path": v.target_path, "reason": v.reason}


def read_dta_metadata_pyreadstat(
    resolved: Path, *, cap: int, include_value_labels: bool, extra_fields: dict[str, Any] | None = None
) -> dict[str, Any]:
    """使用 pyreadstat 仅元数据模式读取 Stata .dta 结构信息。"""
    import pyreadstat  # type: ignore[import-not-found]

    _, pr_meta = pyreadstat.read_dta(str(resolved), metadataonly=True)
    col_names = list(pr_meta.column_names or [])
    col_labels = list(pr_meta.column_labels or [])
    var_types = dict(pr_meta.readstat_variable_types or {})
    var_vlabels = dict(pr_meta.variable_to_label or {})
    variables = [
        {"name": name, "type": str(var_types.get(name, "unknown")), "label": str(col_labels[idx] or "") if idx < len(col_labels) else "", "value_label": str(var_vlabels.get(name, ""))}
        for idx, name in enumerate(col_names[:cap])
    ]
    out: dict[str, Any] = {
        "ok": True, "path": to_posix_path(resolved), "format": "dta",
        "data_label": str(pr_meta.file_label or ""), "n_obs": int(pr_meta.number_rows),
        "n_vars": len(col_names), "truncated": len(col_names) > cap, "variables": variables,
    }
    if extra_fields:
        out.update(extra_fields)
    if include_value_labels:
        out["value_labels"] = {k: {str(c): str(lbl) for c, lbl in tbl.items()} for k, tbl in (pr_meta.value_labels or {}).items()}
    return out


def build_lint_response(
    findings: list[dict[str, Any]],
    guard_hits: list[dict[str, Any]],
    resolved_path: Path | None,
    extra_findings: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """合并语法、安全护栏与附加告警并生成统一静态检查响应。"""
    findings.extend({"rule": h["rule"], "severity": "error", "line": h["line"], "message": h["reason"]} for h in guard_hits)
    if extra_findings:
        findings.extend(extra_findings)
    findings.sort(key=lambda item: (int(item.get("line", 0)), str(item.get("rule", ""))))
    error_count = sum(1 for f in findings if f.get("severity") == "error")
    warning_count = sum(1 for f in findings if f.get("severity") == "warning")
    return {
        "ok": True, "clean": error_count == 0 and warning_count == 0,
        "path": to_posix_path(resolved_path) if resolved_path else None,
        "error_count": error_count, "warning_count": warning_count,
        "policy_violation_count": len(guard_hits), "findings": findings,
    }


def slice_log_artifact(ref: str, entry: dict[str, Any], *, start_line: int, limit: int) -> dict[str, Any]:
    """按 1-based（或负偏移）分页切分缓存日志文本。"""
    full_text = str(entry.get("text", ""))
    lines = full_text.split("\n") if full_text else []
    total = len(lines)
    first = max(1, total + start_line + 1) if start_line < 0 else start_line
    begin = min(max(0, first - 1), total)
    end = min(total, begin + limit)
    return {
        "ok": True, "kind": "log", "ref": ref, "text": "\n".join(lines[begin:end]),
        "start_line": begin + 1, "lines_returned": end - begin, "lines_total": total,
        "bytes_total": int(entry.get("bytes_total", len(full_text.encode("utf-8")))),
        "truncated": end < total, "has_more": end < total,
    }


def relative_posix_path(file_path: Path, root: Path) -> str:
    """返回相对 root 的 POSIX 路径，越界时退回完整 POSIX 路径。"""
    try:
        return to_posix_path(file_path.relative_to(root))
    except ValueError:
        return to_posix_path(file_path)


def register_graph_artifact(
    artifacts: ArtifactStore, *, ref: str, name: str, ext: str, rel_path: str | None, extra: dict[str, Any]
) -> dict[str, Any]:
    """登记图表产物元信息到进程内缓存并返回摘要条目。"""
    mime = f"image/{'svg+xml' if ext == 'svg' else ext}"
    artifacts.put(ref, {"name": name, "format": ext, "mimeType": mime, "path": rel_path, **extra})
    return {"ref": ref, "name": name, "format": ext, "path": rel_path, **extra}


def run_probe_cli(
    *, prog: str, description: str, probe_help: str, path_flag: str, path_dest: str, path_help: str,
    probe_fn: Callable[[str | None], dict[str, Any]], argv: list[str] | None = None,
) -> int:
    """统一外部桥接模块 `--probe` CLI 入口。"""
    parser = argparse.ArgumentParser(prog=prog, description=description)
    parser.add_argument("--probe", action="store_true", help=probe_help)
    parser.add_argument(path_flag, dest=path_dest, default=None, help=path_help)
    args = parser.parse_args(argv)
    if args.probe:
        sys.stdout.write(json.dumps(probe_fn(getattr(args, path_dest)), ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0
    parser.print_help(sys.stderr)
    return 2


def _build_error_envelope(
    *,
    kind: str,
    rc: int,
    message: str,
    run_id: str | None = None,
    command: str | None = None,
    line: int | None = None,
    suggestions: list[dict[str, Any]] | None = None,
    elapsed_ms: int = 1,
    extra_fields: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构造外部桥接统一错误响应信封，支持按桥接类型合并附加字段。"""
    envelope: dict[str, Any] = {
        "ok": False,
        "rc": rc,
        "run_id": run_id or uuid.uuid4().hex[:12],
        "elapsed_ms": max(0, int(elapsed_ms)),
        "log": {
            "head": "",
            "tail": "",
            "lines_total": 0,
            "bytes_total": 0,
            "truncated": False,
            "ref": None,
        },
        "graphs": [],
        "warnings": [],
        "error": {
            "kind": kind,
            "rc": rc,
            "rc_label": kind,
            "message": message,
            "command": command,
            "line": line,
            "suggestions": suggestions or [],
        },
    }
    if extra_fields:
        envelope.update(extra_fields)
    return envelope


class WorkspaceBridgeBase:
    """RBridge / StataBridge 共享的工作区目录与产物缓存基类。"""

    def __init__(
        self,
        *,
        workspace_inputs: str | Path | None = None,
        workspace_outputs: str | Path | None = None,
        workspace_source_dir: str | Path | None = None,
    ) -> None:
        self._inputs_override = str(workspace_inputs) if workspace_inputs is not None else None
        self._outputs_override = str(workspace_outputs) if workspace_outputs is not None else None
        self._source_override = str(workspace_source_dir) if workspace_source_dir is not None else None
        self._artifacts = ArtifactStore()

    @property
    def workspace_inputs(self) -> str | None:
        return self._inputs_override if self._inputs_override is not None else os.environ.get(ENV_WORKSPACE_INPUTS)

    @property
    def workspace_outputs(self) -> str | None:
        return self._outputs_override if self._outputs_override is not None else os.environ.get(ENV_WORKSPACE_OUTPUTS)

    @property
    def workspace_source_dir(self) -> str | None:
        return (
            self._source_override
            if self._source_override is not None
            else os.environ.get(ENV_WORKSPACE_SOURCE_DIR)
        )

    def _protected_dirs(self) -> list[str]:
        out: list[str] = []
        if self.workspace_inputs:
            out.append(self.workspace_inputs)
        if self.workspace_source_dir:
            out.append(self.workspace_source_dir)
        return out

    def _allowed_workspace_dirs(self) -> list[str]:
        out: list[str] = []
        for d in (self.workspace_inputs, self.workspace_outputs, self.workspace_source_dir):
            if d and d.strip():
                out.append(d)
        return out

    def _default_working_dir(self) -> str:
        if self.workspace_outputs:
            return self.workspace_outputs
        return os.getcwd()

    _strip_quotes: Callable[[str], str] = staticmethod(_strip_basic_quotes)

    def _candidate_bases(self, effective_base: str) -> list[str]:
        bases = [effective_base]
        for extra in (self.workspace_inputs, self.workspace_source_dir, self.workspace_outputs):
            if extra and extra not in bases:
                bases.append(extra)
        return bases

    def _resolve_allowed_file(self, raw_path: str, *, base_dir: str | None = None) -> tuple[Path | None, str | None]:
        effective_base = base_dir or self._default_working_dir()
        return resolve_workspace_file(
            raw_path,
            effective_base=effective_base,
            allowed_dirs=self._allowed_workspace_dirs(),
            candidate_bases=self._candidate_bases(effective_base),
            strip_quotes=self._strip_quotes,
        )

    def _resolve_existing_file(
        self, raw_path: str, *, outside_suggestion: str, not_found_message: str, not_found_suggestions: list[dict[str, Any]] | None = None
    ) -> tuple[Path | None, dict[str, Any] | None]:
        resolved, err = self._resolve_allowed_file(raw_path)
        if err is not None:
            return None, bridge_error("policy_blocked", POLICY_RC, err, suggestions=[{"action": outside_suggestion}])
        assert resolved is not None
        if not resolved.is_file():
            return None, bridge_error("file_not_found", 601, not_found_message, suggestions=not_found_suggestions)
        return resolved, None

    def _load_lint_source(
        self, *, code: str | None, file_path: str | None, file_arg_name: str, tool_name: str, file_label: str, outside_suggestion: str
    ) -> tuple[str, Path | None, dict[str, Any] | None]:
        if not code and not file_path:
            return "", None, bridge_error("invalid_request", INVALID_REQUEST_RC, f"Provide either `code` or `{file_arg_name}` to {tool_name}.")
        if not file_path:
            return code or "", None, None
        resolved, err_resp = self._resolve_existing_file(file_path, outside_suggestion=outside_suggestion, not_found_message=f"{file_label} not found: {file_path}")
        if err_resp is not None:
            return "", None, err_resp
        assert resolved is not None
        return resolved.read_text(encoding="utf-8", errors="replace"), resolved, None

    def _scan_nested_includes(
        self, includes: list[tuple[int, str, str]], *, working_dir: str, outside_rule: str, command: str, visited: set[str], scan_nested: Callable[[str, set[str]], list[dict[str, Any]]]
    ) -> list[dict[str, Any]]:
        findings: list[dict[str, Any]] = []
        for lineno, line_text, target in includes:
            resolved, err = self._resolve_allowed_file(target, base_dir=working_dir)
            if err is not None:
                findings.append({"rule": outside_rule, "command": command, "line": lineno, "line_text": line_text, "target_path": target, "reason": err})
                continue
            if resolved is not None and resolved.is_file() and str(resolved) not in visited:
                visited.add(str(resolved))
                try:
                    findings.extend(scan_nested(resolved.read_text(encoding="utf-8", errors="replace"), visited))
                except OSError:
                    pass
        return findings

    def _build_info_payload(self, probe: dict[str, Any]) -> dict[str, Any]:
        return {**probe, "policy": "enforce", "workspace": {"inputsConfigured": bool(self.workspace_inputs), "outputsConfigured": bool(self.workspace_outputs), "sourceConfigured": bool(self.workspace_source_dir)}}

    def _get_graph_artifact(self, ref: str) -> dict[str, Any]:
        entry = self._artifacts.get(ref)
        if entry is not None:
            return {"ok": True, "kind": "graph", "ref": ref, **entry}
        return bridge_error("artifact_not_found", ARTIFACT_NOT_FOUND_RC, f"Graph artifact not found: {ref}")

    def _validate_log_paging(self, start_line: int, max_lines: int) -> tuple[int | None, dict[str, Any] | None]:
        if start_line == 0:
            return None, bridge_error("invalid_request", INVALID_REQUEST_RC, "start_line is 1-based (use 1 for first line or -N for last N lines).")
        return max(1, min(int(max_lines), 1000)), None
