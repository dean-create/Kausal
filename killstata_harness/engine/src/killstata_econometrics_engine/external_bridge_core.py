"""Kausal 外部语言桥接（R / Stata）共享安全内核、路径校验与产物缓存。"""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
import posixpath
import re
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

    def _candidate_bases(self, effective_base: str) -> list[str]:
        bases = [effective_base]
        for extra in (self.workspace_inputs, self.workspace_source_dir, self.workspace_outputs):
            if extra and extra not in bases:
                bases.append(extra)
        return bases
