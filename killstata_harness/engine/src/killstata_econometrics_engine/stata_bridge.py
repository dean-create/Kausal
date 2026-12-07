"""Kausal 内置 Stata MCP 桥接层：只读探测、安全护栏、精简强类型序列化与产物缓存。"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
import glob
import importlib.util
import json
import os
from pathlib import Path
import platform
import plistlib
import posixpath
import re
import shutil
import sys
import threading
import time
from typing import Any, Callable
import uuid

# ─────────────────────────────────────────────────────────────────────────────
# 常量与环境键
# ─────────────────────────────────────────────────────────────────────────────

ENV_WORKSPACE_INPUTS = "KAUSAL_WORKSPACE_INPUTS"
ENV_WORKSPACE_OUTPUTS = "KAUSAL_WORKSPACE_OUTPUTS"
ENV_WORKSPACE_SOURCE_DIR = "KAUSAL_WORKSPACE_SOURCE_DIR"
ENV_CUSTOM_STATA_PATH = "KAUSAL_STATA_PATH"

POLICY_RC = -4
STATA_NOT_FOUND_RC = -10
ARTIFACT_NOT_FOUND_RC = -11
INVALID_REQUEST_RC = -12

_ILLEGAL_PATH_CHARS_RE = re.compile(r"[\r\n\0]")
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_WIN_DRIVE_RE = re.compile(r"^([A-Za-z]):[\\/](.*)$")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")

_MAC_ROOTS: tuple[str, ...] = (
    "/Applications/StataNow",
    "/Applications/Stata19",
    "/Applications/Stata18",
    "/Applications/Stata17",
    "/Applications/Stata16",
    "/Applications/Stata15",
    "/Applications/Stata14",
    "/Applications/Stata",
)
_WIN_ROOTS: tuple[str, ...] = (
    r"C:\Program Files\StataNow",
    r"C:\Program Files\Stata19",
    r"C:\Program Files\Stata18",
    r"C:\Program Files\Stata17",
    r"C:\Program Files\Stata16",
    r"C:\Program Files\Stata15",
    r"C:\Program Files\Stata14",
    r"C:\Program Files\Stata",
)
_LINUX_ROOTS: tuple[str, ...] = (
    "/usr/local/stata19",
    "/usr/local/stata18",
    "/usr/local/stata17",
    "/usr/local/stata16",
    "/usr/local/stata15",
    "/usr/local/stata14",
    "/usr/local/stata13",
    "/usr/local/stata",
)

_MAC_CONSOLE_BINS: tuple[tuple[str, str, str], ...] = (
    ("StataMP.app", "stata-mp", "MP"),
    ("StataSE.app", "stata-se", "SE"),
    ("StataBE.app", "stata-be", "BE"),
    ("Stata.app", "stata", "unknown"),
)
_MAC_GUI_BINS: tuple[tuple[str, str, str], ...] = (
    ("StataMP.app", "StataMP", "MP"),
    ("StataSE.app", "StataSE", "SE"),
    ("StataBE.app", "StataBE", "BE"),
    ("Stata.app", "Stata", "unknown"),
)
_WIN_EXES: tuple[tuple[str, str], ...] = (
    ("StataMP-64.exe", "MP"),
    ("StataSE-64.exe", "SE"),
    ("StataBE-64.exe", "BE"),
    ("Stata-64.exe", "unknown"),
    ("StataMP.exe", "MP"),
    ("StataSE.exe", "SE"),
    ("StataBE.exe", "BE"),
    ("Stata.exe", "unknown"),
)
_LINUX_EXES: tuple[tuple[str, str], ...] = (
    ("stata-mp", "MP"),
    ("stata-se", "SE"),
    ("stata-be", "BE"),
    ("stata", "unknown"),
)


# ─────────────────────────────────────────────────────────────────────────────
# 强制策略环境（Kausal 侧不可绕过）
# ─────────────────────────────────────────────────────────────────────────────


def enforce_command_policy() -> None:
    """强制锁定 STATA_CODE_COMMAND_POLICY=enforce 并移除任何放行白名单。"""
    os.environ["STATA_CODE_COMMAND_POLICY"] = "enforce"
    os.environ.pop("STATA_CODE_POLICY_ALLOW", None)


def validate_stata_path(raw_path: str) -> str:
    """校验用户传入的 Stata 路径不含控制字符。"""
    if not isinstance(raw_path, str):
        raise ValueError("stata_path must be a string")
    if _ILLEGAL_PATH_CHARS_RE.search(raw_path):
        raise ValueError("stata_path must not contain CR, LF, or NUL characters")
    cleaned = raw_path.strip().strip('"').strip("'")
    if not cleaned:
        raise ValueError("stata_path must not be empty")
    return cleaned


def _now_epoch_ms() -> int:
    return int(time.time() * 1000)


# ─────────────────────────────────────────────────────────────────────────────
# 毫秒级纯只读路径探测（绝对不启动 Stata 主进程）
# ─────────────────────────────────────────────────────────────────────────────


def _infer_edition_from_name(name: str) -> str | None:
    low = name.lower()
    if "mp" in low:
        return "MP"
    if "se" in low:
        return "SE"
    if "be" in low:
        return "BE"
    if re.search(r"(^|[^a-z])ic([^a-z]|$)", low):
        return "IC"
    return None


def _infer_version_from_path(path: Path) -> str | None:
    for part in (path.name, path.parent.name, path.parent.parent.name):
        if not part:
            continue
        low = part.lower()
        if "statanow" in low:
            return "StataNow"
        m = re.search(r"stata\s*(\d{2}(?:\.\d+)?)", low)
        if m:
            return m.group(1)
    return None


def _read_macos_plist_version(app_bundle: Path) -> str | None:
    plist_path = app_bundle / "Contents" / "Info.plist"
    if not plist_path.is_file():
        return None
    try:
        with plist_path.open("rb") as fh:
            data = plistlib.load(fh)
        val = data.get("CFBundleShortVersionString") or data.get("CFBundleVersion")
        if isinstance(val, str) and val.strip():
            return val.strip()
    except Exception:
        return None
    return None


def _derive_install_root(target: Path) -> Path:
    """从自定义路径（可能是根目录、utilities、pystata、.app 或可执行文件）推导 Stata 安装根目录。"""
    low_name = target.name.lower()
    if low_name == "pystata" and target.parent.name.lower() == "utilities":
        return target.parent.parent
    if low_name == "utilities":
        return target.parent
    if target.suffix.lower() == ".app":
        return target.parent
    for parent in list(target.parents)[:4]:
        if parent.suffix.lower() == ".app":
            return parent.parent
    if target.is_file() or low_name.endswith(".exe") or low_name in {"stata-mp", "stata-se", "stata-be", "stata"}:
        return target.parent
    return target


def _probe_single_root(
    root: Path,
    *,
    system: str,
    explicit_file: Path | None = None,
) -> dict[str, Any]:
    """在单个 Stata 安装目录下只读检查 pystata 与 console 可执行文件。"""
    pystata_dir = root / "utilities" / "pystata"
    pystata_ok = pystata_dir.is_dir()

    console_exe: Path | None = None
    edition: str | None = None
    version: str | None = _infer_version_from_path(root)

    if explicit_file is not None and explicit_file.is_file():
        console_exe = explicit_file
        edition = _infer_edition_from_name(explicit_file.name)
        if system == "Darwin":
            for parent in list(explicit_file.parents)[:4]:
                if parent.suffix.lower() == ".app":
                    edition = edition or _infer_edition_from_name(parent.name)
                    version = _read_macos_plist_version(parent) or version
                    break

    if console_exe is None:
        if system == "Darwin":
            for bundle_name, bin_name, ed in _MAC_CONSOLE_BINS:
                candidate = root / bundle_name / "Contents" / "MacOS" / bin_name
                if candidate.is_file():
                    console_exe = candidate
                    edition = ed if ed != "unknown" else _infer_edition_from_name(bundle_name)
                    version = _read_macos_plist_version(root / bundle_name) or version
                    break
            if console_exe is None:
                for bin_name, ed in _LINUX_EXES:
                    candidate = root / bin_name
                    if candidate.is_file():
                        console_exe = candidate
                        edition = ed if ed != "unknown" else None
                        break
            if edition is None:
                for bundle_name, gui_bin, ed in _MAC_GUI_BINS:
                    bundle = root / bundle_name
                    if bundle.is_dir() or (bundle / "Contents" / "MacOS" / gui_bin).is_file():
                        edition = ed if ed != "unknown" else None
                        version = _read_macos_plist_version(bundle) or version
                        break
        elif system == "Windows":
            for exe_name, ed in _WIN_EXES:
                candidate = root / exe_name
                if candidate.is_file():
                    console_exe = candidate
                    edition = ed if ed != "unknown" else None
                    break
        else:
            for exe_name, ed in _LINUX_EXES:
                candidate = root / exe_name
                if candidate.is_file():
                    console_exe = candidate
                    edition = ed if ed != "unknown" else None
                    break

    return {
        "root": root,
        "pystata_ok": pystata_ok,
        "console_exe": console_exe,
        "edition": edition,
        "version": version,
    }


def _collect_default_roots(system: str) -> list[Path]:
    roots: list[str] = []
    if system == "Darwin":
        roots.extend(_MAC_ROOTS)
        try:
            for hit in sorted(glob.glob("/Applications/Stata*"), reverse=True):
                if hit not in roots:
                    roots.append(hit)
        except OSError:
            pass
    elif system == "Windows":
        roots.extend(_WIN_ROOTS)
        for base in (r"C:\Program Files", r"C:\Program Files (x86)"):
            try:
                for hit in sorted(glob.glob(os.path.join(base, "Stata*")), reverse=True):
                    if hit not in roots:
                        roots.append(hit)
            except OSError:
                pass
    else:
        roots.extend(_LINUX_ROOTS)
    seen: set[str] = set()
    out: list[Path] = []
    for item in roots:
        if item not in seen:
            seen.add(item)
            out.append(Path(item))
    return out


def probe_stata_installation(
    custom_stata_path: str | None = None,
    *,
    platform_system: str | None = None,
    search_roots: list[str | Path] | None = None,
    check_sys_pystata: bool = True,
    check_path_cli: bool = True,
) -> dict[str, Any]:
    """纯只读探测本机 Stata 安装，返回严格匹配 BuiltinStataProbeResult 的字典。"""
    checked_at = _now_epoch_ms()
    system = platform_system or platform.system()

    raw_custom = custom_stata_path if custom_stata_path is not None else os.environ.get(ENV_CUSTOM_STATA_PATH)
    if raw_custom is not None and raw_custom != "":
        try:
            cleaned = validate_stata_path(raw_custom)
        except ValueError as exc:
            return {
                "available": False,
                "backend": "none",
                "pystataAvailable": False,
                "consoleAvailable": False,
                "reason": str(exc),
                "checkedAt": checked_at,
            }
        target = Path(cleaned).expanduser()
        if not target.exists():
            return {
                "available": False,
                "backend": "none",
                "pystataAvailable": False,
                "consoleAvailable": False,
                "reason": f"Configured Stata path does not exist: {cleaned}",
                "checkedAt": checked_at,
            }
        explicit_file = target if target.is_file() else None
        root = _derive_install_root(target)
        info = _probe_single_root(root, system=system, explicit_file=explicit_file)
        pystata_ok = bool(info["pystata_ok"])
        console_ok = info["console_exe"] is not None
        if not pystata_ok and not console_ok:
            return {
                "available": False,
                "backend": "none",
                "pystataAvailable": False,
                "consoleAvailable": False,
                "reason": f"No pystata utilities or Stata executable found under: {cleaned}",
                "checkedAt": checked_at,
            }
        backend = "pystata" if pystata_ok else "console"
        res: dict[str, Any] = {
            "available": True,
            "stataPath": str(info["console_exe"] if (backend == "console" and info["console_exe"]) else root),
            "backend": backend,
            "pystataAvailable": pystata_ok,
            "consoleAvailable": console_ok,
            "checkedAt": checked_at,
        }
        if info["version"]:
            res["version"] = info["version"]
        if info["edition"]:
            res["edition"] = info["edition"]
        return res

    # 无显式自定义路径：检查环境与系统默认目录
    roots = [Path(r) for r in search_roots] if search_roots is not None else _collect_default_roots(system)
    best_pystata: dict[str, Any] | None = None
    best_console: dict[str, Any] | None = None

    for root in roots:
        if not root.exists():
            continue
        info = _probe_single_root(root, system=system)
        if info["pystata_ok"] and best_pystata is None:
            best_pystata = info
        if info["console_exe"] is not None and best_console is None:
            best_console = info
        if best_pystata is not None and best_console is not None:
            break

    sys_pystata_ok = False
    if best_pystata is None and check_sys_pystata:
        try:
            sys_pystata_ok = importlib.util.find_spec("pystata") is not None
        except Exception:
            sys_pystata_ok = False

    path_cli: str | None = None
    if best_console is None and check_path_cli:
        cli_names = [name for name, _ in (_WIN_EXES if system == "Windows" else _LINUX_EXES)]
        for cli_name in cli_names:
            found = shutil.which(cli_name)
            if found:
                path_cli = found
                break

    pystata_ok = best_pystata is not None or sys_pystata_ok
    console_ok = best_console is not None or path_cli is not None

    if not pystata_ok and not console_ok:
        return {
            "available": False,
            "backend": "none",
            "pystataAvailable": False,
            "consoleAvailable": False,
            "reason": "No local Stata installation detected (neither pystata nor console CLI found).",
            "checkedAt": checked_at,
        }

    chosen = best_pystata or best_console
    backend = "pystata" if pystata_ok else "console"
    stata_path: str | None = None
    version: str | None = None
    edition: str | None = None

    if chosen is not None:
        stata_path = str(chosen["console_exe"] if (backend == "console" and chosen["console_exe"]) else chosen["root"])
        version = chosen["version"]
        edition = chosen["edition"]
    elif path_cli is not None:
        stata_path = path_cli
        edition = _infer_edition_from_name(Path(path_cli).name)
        version = _infer_version_from_path(Path(path_cli))

    out: dict[str, Any] = {
        "available": True,
        "backend": backend,
        "pystataAvailable": pystata_ok,
        "consoleAvailable": console_ok,
        "checkedAt": checked_at,
    }
    if stata_path:
        out["stataPath"] = stata_path
    if version:
        out["version"] = version
    if edition:
        out["edition"] = edition
    return out


# ─────────────────────────────────────────────────────────────────────────────
# 跨平台路径归一化与工作区边界校验
# ─────────────────────────────────────────────────────────────────────────────


def _strip_stata_quotes(raw: str) -> str:
    val = raw.strip()
    if val.startswith('`"') and val.endswith("\"'") and len(val) >= 4:
        return val[2:-2]
    if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
        return val[1:-1]
    return val


def _to_canonical_posix(raw_path: str, base_dir: str | None = None) -> tuple[str, bool]:
    """将 POSIX 或 Windows 路径归一化为便于包含判断的规范正斜杠路径。

    返回 ``(canonical_path, case_insensitive)``。
    """
    cleaned = _strip_stata_quotes(raw_path)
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

    # 相对路径：基于 base_dir 解析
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


def _is_within_dir(target_raw: str, root_raw: str, base_dir: str | None = None) -> bool:
    """判断 target_raw（可为相对/绝对/Windows 路径）是否落在 root_raw 目录内。"""
    if not target_raw or not root_raw:
        return False
    target_norm, t_ci = _to_canonical_posix(target_raw, base_dir=base_dir)
    root_norm, r_ci = _to_canonical_posix(root_raw, base_dir=None)
    if not target_norm or not root_norm:
        return False
    ci = t_ci or r_ci
    t_cmp = target_norm.lower() if ci else target_norm
    r_cmp = root_norm.lower().rstrip("/") if ci else root_norm.rstrip("/")
    if not r_cmp:
        return False
    return t_cmp == r_cmp or t_cmp.startswith(r_cmp + "/")


def to_stata_posix_path(path: str | Path) -> str:
    """统一将路径转换为 Stata 跨平台安全的正斜杠格式。"""
    return str(path).replace("\\", "/")


# ─────────────────────────────────────────────────────────────────────────────
# Stata 静态安全扫描（原始数据只读保护 + log close _all 护栏）
# ─────────────────────────────────────────────────────────────────────────────

_STATA_PREFIXES: frozenset[str] = frozenset(
    {
        "capture",
        "cap",
        "quietly",
        "quiet",
        "quie",
        "qui",
        "noisily",
        "noisi",
        "nois",
        "noi",
    }
)
_WORD_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_LINE_COMMENT_RE = re.compile(r"(^|\s)//(?!/)[^\n]*$")
_STAR_COMMENT_RE = re.compile(r"^\s*\*")
_LOG_CLOSE_ALL_RE = re.compile(
    r"^(?P<prefix>(?:(?:capture|cap|quietly|quiet|quie|qui|noisily|noisi|nois|noi)\s*:?\s*)*)"
    r"log\s+(?:c|cl|clo|clos|close)\s+_all\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class GuardViolation:
    rule: str
    command: str
    line_number: int
    line_text: str
    target_path: str | None
    reason: str


def _strip_block_comments(code: str) -> str:
    """剥离 /* ... */ 块注释，保留换行符以维持行号一致。"""
    def _repl(match: re.Match[str]) -> str:
        return "\n" * match.group(0).count("\n")

    return re.sub(r"/\*.*?\*/", _repl, code, flags=re.DOTALL)


def _iter_logical_statements(code: str) -> list[tuple[int, str]]:
    """展开 /// 续行与 #delimit ;，返回 (1-based 起始行号, 逻辑命令文本) 列表。"""
    cleaned = _strip_block_comments(code.replace("\r\n", "\n").replace("\r", "\n"))
    raw_lines = cleaned.split("\n")

    # 1. 合并 /// 续行
    joined_lines: list[tuple[int, str]] = []
    buf = ""
    buf_start = 1
    continuing = False
    for idx, line in enumerate(raw_lines, start=1):
        if not continuing:
            buf_start = idx
            buf = ""
        if not continuing and _STAR_COMMENT_RE.match(line):
            continue
        m_cont = re.search(r"///[^\n]*$", line)
        if m_cont:
            buf += line[: m_cont.start()] + " "
            continuing = True
            continue
        no_comment = _LINE_COMMENT_RE.sub("", line)
        buf += no_comment
        joined_lines.append((buf_start, buf))
        buf = ""
        continuing = False
    if continuing and buf.strip():
        joined_lines.append((buf_start, buf))

    # 2. 处理 #delimit ;（支持跨行累积直至分号）
    out: list[tuple[int, str]] = []
    semicolon_mode = False
    semi_buf = ""
    semi_start = 1
    for lineno, text in joined_lines:
        stripped = text.strip()
        if not stripped:
            continue
        if stripped.lower().startswith("#delimit"):
            if semicolon_mode and semi_buf.strip():
                out.append((semi_start, semi_buf.strip()))
                semi_buf = ""
            semicolon_mode = ";" in stripped
            continue
        if not semicolon_mode:
            out.append((lineno, stripped))
            continue
        if not semi_buf.strip():
            semi_start = lineno
        semi_buf = f"{semi_buf} {stripped}".strip() if semi_buf else stripped
        while ";" in semi_buf:
            head, rest = semi_buf.split(";", 1)
            if head.strip():
                out.append((semi_start, head.strip()))
            semi_buf = rest.strip()
            semi_start = lineno
    if semicolon_mode and semi_buf.strip():
        out.append((semi_start, semi_buf.strip()))
    return out


def _strip_prefixes(stmt: str) -> str:
    rest = stmt.strip()
    while rest:
        # 剥离 by varlist: / bysort varlist: / version 18:
        colon_m = re.match(r"^(?:by|bysort|bys|version)\b[^:]*:\s*", rest, re.IGNORECASE)
        if colon_m:
            rest = rest[colon_m.end() :].lstrip()
            continue
        m = _WORD_RE.match(rest)
        if not m:
            break
        word = m.group(0).lower()
        if word in _STATA_PREFIXES:
            rest = rest[m.end() :].lstrip()
            if rest.startswith(":"):
                rest = rest[1:].lstrip()
            continue
        break
    return rest


def _split_command_and_options(stmt: str) -> tuple[str, str]:
    """按引号外的第一个逗号拆分为 (主命令部分, 选项部分)。"""
    in_quote = False
    i = 0
    n = len(stmt)
    while i < n:
        ch = stmt[i]
        if ch == '"':
            in_quote = not in_quote
        elif ch == "," and not in_quote:
            return stmt[:i].strip(), stmt[i + 1 :].strip()
        i += 1
    return stmt.strip(), ""


def _tokenize_stata_args(text: str) -> list[str]:
    """将 Stata 参数串拆分为 token，完整保留 `"..."' 与 "..." 引号内的空格与路径。"""
    tokens: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        if text[i : i + 2] == '`"':
            end = text.find("\"'", i + 2)
            if end == -1:
                tokens.append(text[i:])
                break
            tokens.append(text[i : end + 2])
            i = end + 2
        elif text[i] == '"':
            end = text.find('"', i + 1)
            if end == -1:
                tokens.append(text[i:])
                break
            tokens.append(text[i : end + 1])
            i = end + 1
        else:
            j = i
            while j < n and not text[j].isspace():
                j += 1
            tokens.append(text[i:j])
            i = j
    return tokens


def _extract_using_target(tokens: list[str]) -> str | None:
    for idx, tok in enumerate(tokens):
        if tok.lower() == "using" and idx + 1 < len(tokens):
            return _strip_stata_quotes(tokens[idx + 1])
    return None


def _extract_write_targets(stmt: str) -> list[tuple[str, str | None]]:
    """从单条逻辑 Stata 语句中提取 (命令名, 写入目标路径或 None)。

    当返回 ``("save", None)`` 时表示裸 ``save, replace``（覆写当前加载的数据文件）。
    """
    body = _strip_prefixes(stmt)
    if not body:
        return []
    main_part, opts_part = _split_command_and_options(body)
    tokens = _tokenize_stata_args(main_part)
    if not tokens:
        return []
    cmd = tokens[0].lower()

    # save / sa / sav / saveold
    if cmd in {"sa", "sav", "save", "saveold"}:
        if len(tokens) >= 2:
            return [(cmd, _strip_stata_quotes(tokens[1]))]
        return [(cmd, None)]

    # export delimited / export excel / export sasxport* / export dbase ...
    if cmd == "export":
        using_target = _extract_using_target(tokens[1:])
        if using_target:
            return [("export", using_target)]
        if len(tokens) >= 3 and tokens[1].lower() in {"delimited", "excel", "sasxport5", "sasxport8", "dbase"}:
            return [("export", _strip_stata_quotes(tokens[2]))]
        return []

    # outsheet / outfile / outreg / outreg2 / esttab / estout / eststo
    if cmd in {"outsheet", "outfile", "outreg", "outreg2", "esttab", "estout", "eststo"}:
        using_target = _extract_using_target(tokens[1:])
        if using_target:
            return [(cmd, using_target)]
        return []

    # file open <handle> using <path>, write|replace|append|all
    if cmd == "file" and len(tokens) >= 2 and tokens[1].lower() == "open":
        using_target = _extract_using_target(tokens[2:])
        if using_target:
            opt_words = {w.lower() for w in _WORD_RE.findall(opts_part)}
            is_read_only = "read" in opt_words and not (opt_words & {"write", "w", "replace", "append", "all"})
            if not is_read_only:
                return [("file open", using_target)]
        return []

    # log using <path> / cmdlog using <path>
    if cmd in {"log", "cmdlog"} and len(tokens) >= 3 and tokens[1].lower() == "using":
        return [(f"{cmd} using", _strip_stata_quotes(tokens[2]))]

    # graph export <path> / gr export <path> / graph save <path>
    if cmd in {"graph", "gr", "gra", "grap"} and len(tokens) >= 3:
        sub = tokens[1].lower()
        if sub in {"export", "save"}:
            return [(f"graph {sub}", _strip_stata_quotes(tokens[2]))]
        return []

    # putexcel set <path> / putdocx save <path> / putpdf save <path>
    if cmd == "putexcel" and len(tokens) >= 3 and tokens[1].lower() == "set":
        return [("putexcel set", _strip_stata_quotes(tokens[2]))]
    if cmd in {"putdocx", "putpdf"} and len(tokens) >= 3 and tokens[1].lower() == "save":
        return [(f"{cmd} save", _strip_stata_quotes(tokens[2]))]

    # copy <src> <dst>
    if cmd == "copy" and len(tokens) >= 3:
        return [("copy", _strip_stata_quotes(tokens[2]))]

    return []


def _extract_use_target(stmt: str) -> str | None:
    body = _strip_prefixes(stmt)
    if not body:
        return None
    main_part, _ = _split_command_and_options(body)
    tokens = _tokenize_stata_args(main_part)
    if not tokens:
        return None
    cmd = tokens[0].lower()
    if cmd in {"u", "us", "use"}:
        using_target = _extract_using_target(tokens[1:])
        if using_target:
            return using_target
        if len(tokens) >= 2:
            return _strip_stata_quotes(tokens[1])
    return None


def _extract_cd_target(stmt: str) -> str | None:
    body = _strip_prefixes(stmt)
    if not body:
        return None
    main_part, _ = _split_command_and_options(body)
    tokens = _tokenize_stata_args(main_part)
    if len(tokens) >= 2 and tokens[0].lower() in {"cd", "chdir"}:
        return _strip_stata_quotes(tokens[1])
    return None


def _is_clear_data_stmt(stmt: str) -> bool:
    body = _strip_prefixes(stmt)
    if not body:
        return False
    main_part, _ = _split_command_and_options(body)
    tokens = _tokenize_stata_args(main_part)
    if not tokens:
        return False
    if tokens[0].lower() == "clear":
        return len(tokens) == 1 or tokens[1].lower() in {"all", "data"}
    return False


def _extract_do_targets(stmt: str) -> list[str]:
    body = _strip_prefixes(stmt)
    if not body:
        return []
    main_part, _ = _split_command_and_options(body)
    tokens = _tokenize_stata_args(main_part)
    if len(tokens) >= 2 and tokens[0].lower() in {"do", "run"}:
        return [_strip_stata_quotes(tokens[1])]
    return []


def scan_readonly_violations(
    code: str,
    *,
    protected_dirs: list[str],
    working_dir: str | None = None,
    initial_loaded_protected: str | None = None,
    state_out: dict[str, Any] | None = None,
) -> list[GuardViolation]:
    """静态扫描 Stata 代码，拦截指向原始数据目录（inputs / sourceDir）的写/覆写命令。"""
    active_protected = [d for d in protected_dirs if d and d.strip()]
    if not active_protected:
        return []

    violations: list[GuardViolation] = []
    current_dir: str | None = working_dir
    current_loaded_protected: str | None = initial_loaded_protected

    for lineno, stmt in _iter_logical_statements(code):
        cd_target = _extract_cd_target(stmt)
        if cd_target:
            resolved_cd, _ = _to_canonical_posix(cd_target, base_dir=current_dir)
            if resolved_cd:
                current_dir = resolved_cd
            continue

        if _is_clear_data_stmt(stmt):
            current_loaded_protected = None
            continue

        use_target = _extract_use_target(stmt)
        if use_target:
            if any(_is_within_dir(use_target, pdir, base_dir=current_dir) for pdir in active_protected):
                current_loaded_protected = use_target
            else:
                current_loaded_protected = None

        for cmd_name, target in _extract_write_targets(stmt):
            if target is None:
                # 裸 `save, replace` 且当前会话已加载受保护目录的文件
                if current_loaded_protected is not None:
                    violations.append(
                        GuardViolation(
                            rule="readonly-input-protection",
                            command=cmd_name,
                            line_number=lineno,
                            line_text=stmt,
                            target_path=current_loaded_protected,
                            reason=(
                                f"`{cmd_name}` without an explicit path would overwrite the read-only "
                                f"dataset loaded from {current_loaded_protected!r}. Save to outputs/stata/ instead."
                            ),
                        )
                    )
                continue

            for pdir in active_protected:
                if _is_within_dir(target, pdir, base_dir=current_dir):
                    violations.append(
                        GuardViolation(
                            rule="readonly-input-protection",
                            command=cmd_name,
                            line_number=lineno,
                            line_text=stmt,
                            target_path=target,
                            reason=(
                                f"`{cmd_name}` targets read-only directory ({pdir}): {target!r}. "
                                "Original input/source data is strictly read-only; write outputs under outputs/stata/."
                            ),
                        )
                    )
                    break

    if state_out is not None:
        state_out["current_dir"] = current_dir
        state_out["loaded_protected"] = current_loaded_protected

    return violations


def sanitize_log_close_all(code: str) -> tuple[str, list[dict[str, Any]]]:
    """拦截/改写 `log close _all` 避免中断内部日志捕获（吸收 hanlulong/stata-mcp 防护）。"""
    warnings: list[dict[str, Any]] = []
    out_lines: list[str] = []
    for lineno, line in enumerate(code.replace("\r\n", "\n").split("\n"), start=1):
        stripped = line.strip()
        if not stripped or _STAR_COMMENT_RE.match(line):
            out_lines.append(line)
            continue
        code_part = _LINE_COMMENT_RE.sub("", stripped).strip()
        if _LOG_CLOSE_ALL_RE.match(code_part):
            out_lines.append(f"* [kausal-guard] neutralized line {lineno}: {stripped}")
            warnings.append(
                {
                    "kind": "kausal_guard",
                    "line": lineno,
                    "message": (
                        f"Line {lineno}: neutralized `log close _all` to protect internal Stata log capture."
                    ),
                }
            )
        else:
            out_lines.append(line)
    return "\n".join(out_lines), warnings


# ─────────────────────────────────────────────────────────────────────────────
# 产物引用缓存（大日志 / 大矩阵 / 图表元数据分页拉取）
# ─────────────────────────────────────────────────────────────────────────────


class ArtifactStore:
    """线程安全的进程内产物缓存，兼容 stata_code.core._refs。"""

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


# ─────────────────────────────────────────────────────────────────────────────
# 精简强类型错误构造器
# ─────────────────────────────────────────────────────────────────────────────


def _build_error_envelope(
    *,
    kind: str,
    rc: int,
    message: str,
    session_id: str = "main",
    run_id: str | None = None,
    command: str | None = None,
    line: int | None = None,
    suggestions: list[dict[str, Any]] | None = None,
    elapsed_ms: int = 1,
    backend: str = "none",
) -> dict[str, Any]:
    return {
        "ok": False,
        "rc": rc,
        "run_id": run_id or uuid.uuid4().hex[:12],
        "session_id": session_id,
        "elapsed_ms": max(0, int(elapsed_ms)),
        "stata": {
            "version": None,
            "edition": "unknown",
            "backend": backend,
        },
        "results": {
            "r": {"scalars": {}, "macros": {}, "matrices": {}},
            "e": {"scalars": {}, "macros": {}, "matrices": {}},
            "last_estimation_cmd": None,
            "estimation": None,
        },
        "log": {
            "head": "",
            "tail": "",
            "lines_total": 0,
            "bytes_total": 0,
            "truncated": False,
            "ref": None,
        },
        "graphs": [],
        "dataset": {
            "frame": "default",
            "n_obs": 0,
            "n_vars": 0,
            "filename": None,
        },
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


# ─────────────────────────────────────────────────────────────────────────────
# 核心桥接类 StataBridge（支持可注入 Runner 工厂）
# ─────────────────────────────────────────────────────────────────────────────


class StataBridge:
    """Kausal 内置 Stata MCP 桥接层，封装安全护栏、执行、图表导出与产物分页。"""

    def __init__(
        self,
        *,
        workspace_inputs: str | Path | None = None,
        workspace_outputs: str | Path | None = None,
        workspace_source_dir: str | Path | None = None,
        custom_stata_path: str | None = None,
        runner_factory: Callable[[], Any] | None = None,
        probe_fn: Callable[[str | None], dict[str, Any]] | None = None,
    ) -> None:
        enforce_command_policy()
        self._inputs_override = str(workspace_inputs) if workspace_inputs is not None else None
        self._outputs_override = str(workspace_outputs) if workspace_outputs is not None else None
        self._source_override = str(workspace_source_dir) if workspace_source_dir is not None else None
        self._custom_stata_override = custom_stata_path
        self._runner_factory = runner_factory
        self._probe_fn = probe_fn or probe_stata_installation
        self._artifacts = ArtifactStore()
        self._runner_instance: Any = None
        self._runner_lock = threading.Lock()
        self._session_loaded_protected: dict[str, str | None] = {}
        self._session_cwd: dict[str, str] = {}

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

    @property
    def custom_stata_path(self) -> str | None:
        return (
            self._custom_stata_override
            if self._custom_stata_override is not None
            else os.environ.get(ENV_CUSTOM_STATA_PATH)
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

    def _resolve_allowed_file(self, raw_path: str, *, base_dir: str | None = None) -> tuple[Path | None, str | None]:
        """校验路径合法且位于允许的工作区目录内。返回 ``(resolved_path, error_message)``。"""
        if not isinstance(raw_path, str) or not raw_path.strip():
            return None, "File path must be a non-empty string."
        if _ILLEGAL_PATH_CHARS_RE.search(raw_path):
            return None, "File path contains illegal control characters."
        cleaned = _strip_stata_quotes(raw_path)
        effective_base = base_dir or self._default_working_dir()
        allowed = self._allowed_workspace_dirs()

        # 如果是相对路径且在 outputs 下不存在，也尝试 inputs / source_dir
        candidate_bases = [effective_base]
        for extra in (self.workspace_inputs, self.workspace_source_dir, self.workspace_outputs):
            if extra and extra not in candidate_bases:
                candidate_bases.append(extra)

        chosen_base = effective_base
        if not Path(cleaned).is_absolute() and not _WIN_DRIVE_RE.match(cleaned):
            for b in candidate_bases:
                if (Path(b) / cleaned.replace("\\", "/")).exists():
                    chosen_base = b
                    break

        if allowed:
            if not any(_is_within_dir(cleaned, root, base_dir=chosen_base) for root in allowed):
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
            return p.resolve(), None
        except OSError:
            return p, None

    def _scan_command_policy(self, code: str) -> list[dict[str, Any]]:
        """调用 stata_code.core.policy.CommandPolicy(mode='enforce').scan(code)。"""
        enforce_command_policy()
        from stata_code.core.policy import CommandPolicy, DEFAULT_BLOCKED

        policy = CommandPolicy(mode="enforce", blocked=DEFAULT_BLOCKED)
        violations = policy.scan(code)
        return [
            {
                "rule": "command-policy",
                "command": v.command,
                "line": v.line_number,
                "line_text": v.line_text,
                "reason": v.reason,
            }
            for v in violations
        ]

    def _scan_all_guards(
        self,
        code: str,
        *,
        working_dir: str,
        visited_do_files: set[str] | None = None,
        initial_loaded_protected: str | None = None,
        state_out: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """同时执行 command policy 扫描、原始数据只读保护扫描与嵌套 do/run 文件扫描。"""
        visited = visited_do_files if visited_do_files is not None else set()
        findings: list[dict[str, Any]] = []
        findings.extend(self._scan_command_policy(code))

        ro_violations = scan_readonly_violations(
            code,
            protected_dirs=self._protected_dirs(),
            working_dir=working_dir,
            initial_loaded_protected=initial_loaded_protected,
            state_out=state_out,
        )
        for v in ro_violations:
            findings.append(
                {
                    "rule": v.rule,
                    "command": v.command,
                    "line": v.line_number,
                    "line_text": v.line_text,
                    "target_path": v.target_path,
                    "reason": v.reason,
                }
            )

        # 检查内联代码中的 do / run 语句
        for lineno, stmt in _iter_logical_statements(code):
            for do_target in _extract_do_targets(stmt):
                resolved, err = self._resolve_allowed_file(do_target, base_dir=working_dir)
                if err is not None:
                    findings.append(
                        {
                            "rule": "do-path-outside-workspace",
                            "command": "do",
                            "line": lineno,
                            "line_text": stmt,
                            "target_path": do_target,
                            "reason": err,
                        }
                    )
                    continue
                if resolved is not None and resolved.is_file():
                    key = str(resolved)
                    if key not in visited:
                        visited.add(key)
                        try:
                            nested_code = resolved.read_text(encoding="utf-8", errors="replace")
                            findings.extend(
                                self._scan_all_guards(
                                    nested_code,
                                    working_dir=working_dir,
                                    visited_do_files=visited,
                                    initial_loaded_protected=(
                                        state_out.get("loaded_protected")
                                        if state_out is not None
                                        else initial_loaded_protected
                                    ),
                                )
                            )
                        except OSError:
                            pass
        return findings

    def _get_runner(self) -> Any:
        if self._runner_factory is not None:
            with self._runner_lock:
                if self._runner_instance is None:
                    self._runner_instance = self._runner_factory()
                return self._runner_instance
        return None

    # ── 工具 1: stata_info ────────────────────────────────────────────────

    def stata_info(self) -> dict[str, Any]:
        """纯只读探测本机 Stata 安装状态，不启动 Stata 主进程。"""
        probe = self._probe_fn(self.custom_stata_path)
        return {
            **probe,
            "policy": "enforce",
            "workspace": {
                "inputsConfigured": bool(self.workspace_inputs),
                "outputsConfigured": bool(self.workspace_outputs),
                "sourceConfigured": bool(self.workspace_source_dir),
            },
        }

    # ── 工具 2: stata_inspect_data ────────────────────────────────────────

    def stata_inspect_data(
        self,
        path: str,
        *,
        max_vars: int = 200,
        include_value_labels: bool = True,
    ) -> dict[str, Any]:
        """只读检查工作区内的 .dta 数据集元信息（变量、类型、标签、值标签），不启动 Stata。"""
        resolved, err = self._resolve_allowed_file(path)
        if err is not None:
            return {
                "ok": False,
                "error": {
                    "kind": "policy_blocked",
                    "rc": POLICY_RC,
                    "rc_label": "policy_blocked",
                    "message": err,
                    "suggestions": [
                        {"action": "Specify a dataset path located inside the workspace inputs/outputs/source directory."}
                    ],
                },
            }
        assert resolved is not None
        if not resolved.is_file():
            return {
                "ok": False,
                "error": {
                    "kind": "file_not_found",
                    "rc": 601,
                    "rc_label": "file_not_found",
                    "message": f"Dataset file not found: {path}",
                    "suggestions": [{"action": "Check the filename under workspace inputs or outputs."}],
                },
            }

        cap = max(1, min(int(max_vars), 1000))
        suffix = resolved.suffix.lower()
        if suffix != ".dta":
            return {
                "ok": False,
                "error": {
                    "kind": "invalid_request",
                    "rc": INVALID_REQUEST_RC,
                    "rc_label": "invalid_request",
                    "message": f"stata_inspect_data supports .dta files; got {resolved.suffix or '<no extension>'}.",
                    "suggestions": [
                        {"action": "Use Kausal's research_inspect tool for Excel/CSV/Parquet files, or pass a .dta file."}
                    ],
                },
            }

        # 优先使用 stata_code.core.dta_edit.read_metadata（纯 Python，零重依赖）
        try:
            from stata_code.core.dta_edit import read_metadata

            meta = read_metadata(resolved)
            meta_dict = meta.to_dict()
            all_vars = meta_dict.get("variables", [])
            n_vars = len(all_vars)
            variables = all_vars[:cap]
            n_obs: int | None = None
            try:
                import pyreadstat  # type: ignore[import-not-found]

                _, pr_meta = pyreadstat.read_dta(str(resolved), metadataonly=True)
                n_obs = int(pr_meta.number_rows)
            except Exception:
                n_obs = None

            out: dict[str, Any] = {
                "ok": True,
                "path": to_stata_posix_path(resolved),
                "format": "dta",
                "release": meta_dict.get("release"),
                "data_label": meta_dict.get("data_label", ""),
                "n_obs": n_obs,
                "n_vars": n_vars,
                "truncated": n_vars > cap,
                "variables": variables,
                "notes": meta_dict.get("notes", []),
            }
            if include_value_labels:
                out["value_labels"] = meta_dict.get("value_labels", {})
            return out
        except Exception as dta_exc:
            # 兼容旧版 Stata (<117) .dta：回退到 pyreadstat metadataonly
            try:
                import pyreadstat  # type: ignore[import-not-found]

                _, pr_meta = pyreadstat.read_dta(str(resolved), metadataonly=True)
                col_names = list(pr_meta.column_names or [])
                col_labels = list(pr_meta.column_labels or [])
                var_types = dict(pr_meta.readstat_variable_types or {})
                var_vlabels = dict(pr_meta.variable_to_label or {})
                variables = []
                for idx, name in enumerate(col_names[:cap]):
                    variables.append(
                        {
                            "name": name,
                            "type": str(var_types.get(name, "unknown")),
                            "label": str(col_labels[idx] or "") if idx < len(col_labels) else "",
                            "value_label": str(var_vlabels.get(name, "")),
                        }
                    )
                out = {
                    "ok": True,
                    "path": to_stata_posix_path(resolved),
                    "format": "dta",
                    "release": None,
                    "data_label": str(pr_meta.file_label or ""),
                    "n_obs": int(pr_meta.number_rows),
                    "n_vars": len(col_names),
                    "truncated": len(col_names) > cap,
                    "variables": variables,
                    "notes": [],
                }
                if include_value_labels:
                    out["value_labels"] = {
                        k: {str(code): str(lbl) for code, lbl in table.items()}
                        for k, table in (pr_meta.value_labels or {}).items()
                    }
                return out
            except Exception as exc:
                return {
                    "ok": False,
                    "error": {
                        "kind": "file_corrupt",
                        "rc": 612,
                        "rc_label": "file_corrupt",
                        "message": f"Failed to read .dta metadata ({dta_exc}; fallback: {exc}).",
                        "suggestions": [{"action": "Verify the file is a valid Stata .dta dataset."}],
                    },
                }

    # ── 工具 3: stata_lint_do ─────────────────────────────────────────────

    def stata_lint_do(
        self,
        *,
        code: str | None = None,
        do_file: str | None = None,
    ) -> dict[str, Any]:
        """纯静态检查 Stata 代码或 .do 文件（语法 + 安全策略 + 只读保护 + log close _all）。"""
        if not code and not do_file:
            return {
                "ok": False,
                "error": {
                    "kind": "invalid_request",
                    "rc": INVALID_REQUEST_RC,
                    "rc_label": "invalid_request",
                    "message": "Provide either `code` or `do_file` to stata_lint_do.",
                    "suggestions": [],
                },
            }

        source = code or ""
        resolved_do: Path | None = None
        if do_file:
            resolved_do, err = self._resolve_allowed_file(do_file)
            if err is not None:
                return {
                    "ok": False,
                    "error": {
                        "kind": "policy_blocked",
                        "rc": POLICY_RC,
                        "rc_label": "policy_blocked",
                        "message": err,
                        "suggestions": [
                            {"action": "Place the .do file inside workspace inputs, outputs, or sourceDir."}
                        ],
                    },
                }
            assert resolved_do is not None
            if not resolved_do.is_file():
                return {
                    "ok": False,
                    "error": {
                        "kind": "file_not_found",
                        "rc": 601,
                        "rc_label": "file_not_found",
                        "message": f".do file not found: {do_file}",
                        "suggestions": [],
                    },
                }
            source = resolved_do.read_text(encoding="utf-8", errors="replace")

        from stata_code.core.lint import lint_code

        findings: list[dict[str, Any]] = [f.to_dict() for f in lint_code(source)]

        guard_hits = self._scan_all_guards(source, working_dir=self._default_working_dir())
        for hit in guard_hits:
            findings.append(
                {
                    "rule": hit["rule"],
                    "severity": "error",
                    "line": hit["line"],
                    "message": hit["reason"],
                }
            )

        _, log_warnings = sanitize_log_close_all(source)
        for w in log_warnings:
            findings.append(
                {
                    "rule": "log-close-all",
                    "severity": "warning",
                    "line": int(w.get("line", 1)),
                    "message": w["message"],
                }
            )

        findings.sort(key=lambda item: (int(item.get("line", 0)), str(item.get("rule", ""))))
        error_count = sum(1 for f in findings if f.get("severity") == "error")
        warning_count = sum(1 for f in findings if f.get("severity") == "warning")
        return {
            "ok": True,
            "clean": error_count == 0 and warning_count == 0,
            "path": to_stata_posix_path(resolved_do) if resolved_do else None,
            "error_count": error_count,
            "warning_count": warning_count,
            "policy_violation_count": len(guard_hits),
            "findings": findings,
        }

    # ── 工具 4: stata_get_artifact ────────────────────────────────────────

    def stata_get_artifact(
        self,
        ref: str,
        *,
        start_line: int = 1,
        max_lines: int = 100,
        row_start: int = 0,
        max_rows: int = 50,
    ) -> dict[str, Any]:
        """分页拉取缓存的大日志（log://）、大矩阵（matrix://）或图表元信息（graph://）。"""
        if not isinstance(ref, str) or not ref.strip():
            return {
                "ok": False,
                "error": {
                    "kind": "invalid_request",
                    "rc": INVALID_REQUEST_RC,
                    "rc_label": "invalid_request",
                    "message": "Artifact `ref` must be a non-empty string.",
                    "suggestions": [],
                },
            }

        ref = ref.strip()
        if ref.startswith("log://"):
            return self._fetch_log_artifact(ref, start_line=start_line, max_lines=max_lines)
        if ref.startswith("matrix://"):
            return self._fetch_matrix_artifact(ref, row_start=row_start, max_rows=max_rows)
        if ref.startswith("graph://"):
            entry = self._artifacts.get(ref)
            if entry is not None:
                return {"ok": True, "kind": "graph", "ref": ref, **entry}
            return {
                "ok": False,
                "error": {
                    "kind": "artifact_not_found",
                    "rc": ARTIFACT_NOT_FOUND_RC,
                    "rc_label": "artifact_not_found",
                    "message": f"Graph artifact not found: {ref}",
                    "suggestions": [],
                },
            }

        return {
            "ok": False,
            "error": {
                "kind": "invalid_request",
                "rc": INVALID_REQUEST_RC,
                "rc_label": "invalid_request",
                "message": f"Unsupported artifact ref scheme: {ref!r} (expected log://, matrix://, or graph://).",
                "suggestions": [],
            },
        }

    def _fetch_log_artifact(self, ref: str, *, start_line: int, max_lines: int) -> dict[str, Any]:
        if start_line == 0:
            return {
                "ok": False,
                "error": {
                    "kind": "invalid_request",
                    "rc": INVALID_REQUEST_RC,
                    "rc_label": "invalid_request",
                    "message": "start_line is 1-based (use 1 for first line or -N for last N lines).",
                    "suggestions": [],
                },
            }
        limit = max(1, min(int(max_lines), 1000))
        entry = self._artifacts.get(ref)
        if entry is None:
            try:
                from stata_code.core.runner import get_log

                data = get_log(ref, start_line=start_line, max_lines=limit)
                return {
                    "ok": True,
                    "kind": "log",
                    "ref": ref,
                    "text": data["text"],
                    "start_line": data.get("start_line", 1),
                    "lines_returned": data.get("lines_returned", 0),
                    "lines_total": data["lines_total"],
                    "bytes_total": data["bytes_total"],
                    "truncated": bool(data.get("truncated", False)),
                    "has_more": bool(data.get("truncated", False)),
                }
            except Exception:
                return {
                    "ok": False,
                    "error": {
                        "kind": "artifact_not_found",
                        "rc": ARTIFACT_NOT_FOUND_RC,
                        "rc_label": "artifact_not_found",
                        "message": f"Log artifact not found: {ref}",
                        "suggestions": [],
                    },
                }

        full_text = str(entry.get("text", ""))
        lines = full_text.split("\n") if full_text else []
        total = len(lines)
        first = start_line
        if first < 0:
            first = max(1, total + first + 1)
        begin = min(max(0, first - 1), total)
        end = min(total, begin + limit)
        chunk = "\n".join(lines[begin:end])
        return {
            "ok": True,
            "kind": "log",
            "ref": ref,
            "text": chunk,
            "start_line": begin + 1,
            "lines_returned": end - begin,
            "lines_total": total,
            "bytes_total": int(entry.get("bytes_total", len(full_text.encode("utf-8")))),
            "truncated": end < total,
            "has_more": end < total,
        }

    def _fetch_matrix_artifact(self, ref: str, *, row_start: int, max_rows: int) -> dict[str, Any]:
        start = max(0, int(row_start))
        limit = max(1, min(int(max_rows), 500))
        entry = self._artifacts.get(ref)
        if entry is None:
            try:
                from stata_code.core.runner import get_matrix

                entry = get_matrix(ref)
            except Exception:
                return {
                    "ok": False,
                    "error": {
                        "kind": "artifact_not_found",
                        "rc": ARTIFACT_NOT_FOUND_RC,
                        "rc_label": "artifact_not_found",
                        "message": f"Matrix artifact not found: {ref}",
                        "suggestions": [],
                    },
                }

        rows = list(entry.get("rows", []))
        cols = list(entry.get("cols", []))
        values = list(entry.get("values", []))
        total_rows = len(values)
        end = min(total_rows, start + limit)
        return {
            "ok": True,
            "kind": "matrix",
            "ref": ref,
            "rows": rows[start:end],
            "cols": cols,
            "values": values[start:end],
            "total_rows": total_rows,
            "total_cols": len(cols),
            "row_start": start,
            "rows_returned": end - start,
            "truncated": end < total_rows,
            "has_more": end < total_rows,
        }

    # ── 工具 5: stata_sessions ────────────────────────────────────────────

    def stata_sessions(self) -> dict[str, Any]:
        """只读列出当前活跃 Stata 会话，不主动拉起新 Stata 进程。"""
        runner = self._get_runner()
        if runner is not None and hasattr(runner, "list_sessions"):
            sessions = runner.list_sessions()
            return {"ok": True, "sessions": list(sessions)}

        # 仅检查已初始化的默认 pool，避免懒初始化前启动 Stata
        try:
            from stata_code.core import _pool

            pool = _pool._default_pool
            if pool is None:
                return {"ok": True, "sessions": []}
            detailed = pool.list_session_info_detailed(per_worker_timeout_ms=2000)
            return {
                "ok": True,
                "sessions": detailed.get("sessions", []),
                **(
                    {"warnings": detailed["warnings"]}
                    if detailed.get("warnings")
                    else {}
                ),
            }
        except Exception:
            return {"ok": True, "sessions": []}

    # ── 工具 6: stata_run ─────────────────────────────────────────────────

    def stata_run(
        self,
        *,
        code: str | None = None,
        do_file: str | None = None,
        session_id: str = "main",
        timeout_ms: int = 300_000,
        working_dir: str | None = None,
        include_full_log: bool = False,
        include_results: str = "scalars",
        include_estimation: str = "full",
    ) -> dict[str, Any]:
        """执行 Stata 代码或 .do 文件，施加全量安全护栏、图表导出与精简强类型序列化。"""
        t0 = time.monotonic()
        enforce_command_policy()
        run_id = uuid.uuid4().hex[:12]

        if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
            return _build_error_envelope(
                kind="invalid_request",
                rc=INVALID_REQUEST_RC,
                message=f"Invalid session_id {session_id!r}: must match [A-Za-z0-9_-]{{1,64}}.",
                session_id="main",
                run_id=run_id,
            )

        if not code and not do_file:
            return _build_error_envelope(
                kind="invalid_request",
                rc=INVALID_REQUEST_RC,
                message="Either `code` or `do_file` must be provided to stata_run.",
                session_id=session_id,
                run_id=run_id,
            )

        effective_workdir = working_dir or self._default_working_dir()
        if working_dir is not None:
            if _ILLEGAL_PATH_CHARS_RE.search(working_dir):
                return _build_error_envelope(
                    kind="invalid_request",
                    rc=INVALID_REQUEST_RC,
                    message="working_dir contains illegal control characters.",
                    session_id=session_id,
                    run_id=run_id,
                )
            allowed = self._allowed_workspace_dirs()
            if allowed and not any(_is_within_dir(working_dir, root) for root in allowed):
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=f"working_dir {working_dir!r} is outside allowed workspace directories.",
                    session_id=session_id,
                    run_id=run_id,
                )

        # 处理 do_file 校验与内容预扫描（持久化会话状态追踪）
        guard_warnings: list[dict[str, Any]] = []
        scan_base_dir = (
            working_dir
            if working_dir is not None
            else self._session_cwd.get(session_id, effective_workdir)
        )
        session_state: dict[str, Any] = {
            "current_dir": scan_base_dir,
            "loaded_protected": self._session_loaded_protected.get(session_id),
        }
        effective_code = code or ""
        if do_file is not None:
            if '"' in do_file:
                return _build_error_envelope(
                    kind="invalid_request",
                    rc=INVALID_REQUEST_RC,
                    message="do_file path must not contain double-quote characters.",
                    session_id=session_id,
                    run_id=run_id,
                )
            resolved_do, err = self._resolve_allowed_file(do_file, base_dir=effective_workdir)
            if err is not None:
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=err,
                    session_id=session_id,
                    run_id=run_id,
                    suggestions=[
                        {"action": "Place .do scripts inside workspace inputs, outputs, or sourceDir."}
                    ],
                )
            assert resolved_do is not None
            if '"' in str(resolved_do):
                return _build_error_envelope(
                    kind="invalid_request",
                    rc=INVALID_REQUEST_RC,
                    message="Resolved do_file path must not contain double-quote characters.",
                    session_id=session_id,
                    run_id=run_id,
                )
            if not resolved_do.is_file():
                return _build_error_envelope(
                    kind="file_not_found",
                    rc=601,
                    message=f".do file not found: {do_file}",
                    session_id=session_id,
                    run_id=run_id,
                )
            do_content = resolved_do.read_text(encoding="utf-8", errors="replace")
            do_violations = self._scan_all_guards(
                do_content,
                working_dir=session_state["current_dir"],
                visited_do_files={str(resolved_do)},
                initial_loaded_protected=session_state["loaded_protected"],
                state_out=session_state,
            )
            if do_violations:
                first = do_violations[0]
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=first["reason"],
                    session_id=session_id,
                    run_id=run_id,
                    command=first.get("line_text"),
                    line=first.get("line"),
                    suggestions=[
                        {
                            "action": (
                                "Remove blocked OS/delete commands and write all outputs "
                                "under KAUSAL_WORKSPACE_OUTPUTS/stata/ instead of inputs/source."
                            )
                        }
                    ],
                )
            sanitized_do, do_log_warnings = sanitize_log_close_all(do_content)
            target_do = resolved_do
            if do_log_warnings:
                guard_warnings.extend(do_log_warnings)
                sanitized_dir = Path(self.workspace_outputs or effective_workdir) / "stata" / "_sanitized"
                sanitized_dir.mkdir(parents=True, exist_ok=True)
                target_do = sanitized_dir / f"{run_id}.do"
                target_do.write_text(sanitized_do, encoding="utf-8")
            posix_do = to_stata_posix_path(target_do)
            do_stmt = f'do "{posix_do}"'
            effective_code = f"{do_stmt}\n{effective_code}".strip() if effective_code else do_stmt

        # 扫描内联代码（含 OS 逃逸与只读输入保护）
        inline_violations = self._scan_all_guards(
            effective_code,
            working_dir=session_state["current_dir"],
            initial_loaded_protected=session_state["loaded_protected"],
            state_out=session_state,
        )
        if inline_violations:
            first = inline_violations[0]
            return _build_error_envelope(
                kind="policy_blocked",
                rc=POLICY_RC,
                message=first["reason"],
                session_id=session_id,
                run_id=run_id,
                command=first.get("line_text"),
                line=first.get("line"),
                suggestions=[
                    {
                        "action": (
                            "Remove blocked commands or redirect file writes to outputs/stata/."
                        )
                    }
                ],
            )

        # 预处理中和 log close _all
        sanitized_code, log_close_warnings = sanitize_log_close_all(effective_code)
        guard_warnings.extend(log_close_warnings)

        # 记录本次安全检查后的持久会话状态（cd 与受保护数据加载态）
        if session_state.get("current_dir"):
            self._session_cwd[session_id] = str(session_state["current_dir"])
        self._session_loaded_protected[session_id] = session_state.get("loaded_protected")

        # 执行（优先使用注入的 Fake/自定义 Runner）
        runner = self._get_runner()
        if runner is not None:
            raw_result = runner.execute(
                sanitized_code,
                session_id=session_id,
                timeout_ms=timeout_ms,
                working_dir=effective_workdir,
                include_full_log=include_full_log,
                include_results=include_results,
                include_estimation=include_estimation,
            )
            return self._serialize_and_export(
                raw_result,
                run_id=run_id,
                session_id=session_id,
                extra_warnings=guard_warnings,
                runner=runner,
                elapsed_fallback_ms=int((time.monotonic() - t0) * 1000),
            )

        # 真实环境路径：先只读探测，无 Stata 时优雅返回 stata_not_found
        probe = self._probe_fn(self.custom_stata_path)
        if not probe.get("available"):
            return _build_error_envelope(
                kind="stata_not_found",
                rc=STATA_NOT_FOUND_RC,
                message=str(
                    probe.get("reason")
                    or "No local Stata installation detected. Configure Stata path in Kausal MCP settings."
                ),
                session_id=session_id,
                run_id=run_id,
                elapsed_ms=int((time.monotonic() - t0) * 1000),
                suggestions=[
                    {
                        "action": (
                            "Install Stata 17+ (pystata) or Stata 13+ (console CLI), or set "
                            "the custom Stata installation path in Settings -> MCP."
                        )
                    }
                ],
            )

        stata_path = probe.get("stataPath")
        backend = probe.get("backend", "none")
        if stata_path:
            if backend == "pystata":
                os.environ["STATA_CODE_PYSTATA_PATH"] = str(Path(stata_path) / "utilities")
                os.environ["STATA_HOME"] = str(stata_path)
            elif backend == "console":
                os.environ["STATA_CODE_STATA_CLI"] = str(stata_path)

        try:
            if backend == "pystata":
                from stata_code.core._pool import pool_execute

                raw_result = pool_execute(
                    sanitized_code,
                    session_id=session_id,
                    timeout_ms=timeout_ms,
                    working_dir=effective_workdir,
                    include_full_log=include_full_log,
                    include_results=include_results,
                    include_estimation=include_estimation,
                )
            else:
                from stata_code.core.console import execute as console_execute

                raw_result = console_execute(
                    sanitized_code,
                    session_id=session_id,
                    timeout_ms=timeout_ms,
                    working_dir=effective_workdir,
                    include_full_log=include_full_log,
                )
        except Exception as exc:
            return _build_error_envelope(
                kind="adapter_crash",
                rc=-1,
                message=f"Stata execution failed: {type(exc).__name__}: {exc}",
                session_id=session_id,
                run_id=run_id,
                elapsed_ms=int((time.monotonic() - t0) * 1000),
                backend=str(backend),
            )

        return self._serialize_and_export(
            raw_result,
            run_id=run_id,
            session_id=session_id,
            extra_warnings=guard_warnings,
            runner=None,
            elapsed_fallback_ms=int((time.monotonic() - t0) * 1000),
        )

    # ── 精简强类型序列化 + 自动图表导出 + 大对象缓存 ──────────────────────

    def _serialize_and_export(
        self,
        raw: Any,
        *,
        run_id: str,
        session_id: str,
        extra_warnings: list[dict[str, str]],
        runner: Any,
        elapsed_fallback_ms: int,
    ) -> dict[str, Any]:
        if hasattr(raw, "model_dump"):
            data = raw.model_dump(mode="json")
        elif isinstance(raw, dict):
            data = dict(raw)
        else:
            return _build_error_envelope(
                kind="adapter_crash",
                rc=-1,
                message=f"Unexpected runner return type: {type(raw).__name__}",
                session_id=session_id,
                run_id=run_id,
                elapsed_ms=elapsed_fallback_ms,
            )

        # 缓存完整日志（如果 runner 提供了 full_log 或 log.ref）
        log_data = dict(data.get("log") or {})
        log_ref = log_data.get("ref")
        full_log_text = data.get("_full_log")
        if isinstance(full_log_text, str):
            if not log_ref:
                log_ref = f"log://{run_id}"
                log_data["ref"] = log_ref
            self._artifacts.put(
                log_ref,
                {
                    "text": full_log_text,
                    "lines_total": len(full_log_text.split("\n")) if full_log_text else 0,
                    "bytes_total": len(full_log_text.encode("utf-8")),
                },
            )

        # 缓存任何 runner 附带的大矩阵
        extra_matrices = data.get("_matrix_artifacts")
        if isinstance(extra_matrices, dict):
            for mref, mpayload in extra_matrices.items():
                if isinstance(mref, str) and isinstance(mpayload, dict):
                    self._artifacts.put(mref, mpayload)

        # 自动导出图表到 KAUSAL_WORKSPACE_OUTPUTS/stata/graphs/<run_id>/
        exported_graphs = self._export_graphs(
            data.get("graphs") or [],
            run_id=run_id,
            runner=runner,
        )

        # 精简序列化结果结构
        stata_info = data.get("stata") or {}
        results_raw = data.get("results") or {}
        r_raw = results_raw.get("r") or {}
        e_raw = results_raw.get("e") or {}
        dataset_raw = data.get("dataset") or {}

        warnings_list: list[dict[str, Any]] = []
        for w in data.get("warnings") or []:
            if isinstance(w, dict):
                warnings_list.append(
                    {"kind": str(w.get("kind", "warning")), "message": str(w.get("message", ""))}
                )
            else:
                warnings_list.append({"kind": "warning", "message": str(w)})
        warnings_list.extend(extra_warnings)

        error_raw = data.get("error")
        error_out: dict[str, Any] | None = None
        if isinstance(error_raw, dict):
            error_out = {
                "kind": str(error_raw.get("kind", "unknown")),
                "rc": int(error_raw.get("rc", data.get("rc", -1))),
                "rc_label": str(error_raw.get("rc_label", "")),
                "message": str(error_raw.get("message", "")),
                "command": error_raw.get("command"),
                "line": error_raw.get("line"),
                "suggestions": list(error_raw.get("suggestions") or []),
            }

        return {
            "ok": bool(data.get("ok", False)),
            "rc": int(data.get("rc", 0 if data.get("ok") else -1)),
            "run_id": run_id,
            "session_id": str(data.get("session_id") or session_id),
            "elapsed_ms": int(data.get("elapsed_ms", elapsed_fallback_ms)),
            "stata": {
                "version": stata_info.get("version"),
                "edition": stata_info.get("edition", "unknown"),
                "backend": stata_info.get("backend", "pystata"),
            },
            "results": {
                "r": {
                    "scalars": dict(r_raw.get("scalars") or {}),
                    "macros": dict(r_raw.get("macros") or {}),
                    "matrices": dict(r_raw.get("matrices") or {}),
                },
                "e": {
                    "scalars": dict(e_raw.get("scalars") or {}),
                    "macros": dict(e_raw.get("macros") or {}),
                    "matrices": dict(e_raw.get("matrices") or {}),
                },
                "last_estimation_cmd": results_raw.get("last_estimation_cmd"),
                "estimation": results_raw.get("estimation"),
            },
            "log": {
                "head": str(log_data.get("head", "")),
                "tail": str(log_data.get("tail", "")),
                "lines_total": int(log_data.get("lines_total", 0)),
                "bytes_total": int(log_data.get("bytes_total", 0)),
                "truncated": bool(log_data.get("truncated", False)),
                "ref": log_ref,
            },
            "graphs": exported_graphs,
            "dataset": {
                "frame": str(dataset_raw.get("frame", "default")),
                "n_obs": int(dataset_raw.get("n_obs", 0)),
                "n_vars": int(dataset_raw.get("n_vars", 0)),
                "filename": dataset_raw.get("filename"),
            },
            "warnings": warnings_list,
            "error": error_out,
        }

    def _export_graphs(
        self,
        raw_graphs: list[Any],
        *,
        run_id: str,
        runner: Any,
    ) -> list[dict[str, Any]]:
        if not raw_graphs:
            return []

        outputs_root = Path(self.workspace_outputs or self._default_working_dir())
        graphs_dir = outputs_root / "stata" / "graphs" / run_id
        exported: list[dict[str, Any]] = []

        for idx, item in enumerate(raw_graphs, start=1):
            g = item.model_dump(mode="json") if hasattr(item, "model_dump") else dict(item)
            ref = str(g.get("ref") or f"graph://{run_id}/{idx}")
            name = str(g.get("name") or f"Graph{idx}")
            fmt = str(g.get("format") or "png").lower()
            ext = "png" if fmt not in {"png", "svg", "pdf"} else fmt

            raw_bytes: bytes | None = None
            src_file = g.get("file_path")
            if isinstance(src_file, str) and Path(src_file).is_file():
                try:
                    raw_bytes = Path(src_file).read_bytes()
                except OSError:
                    raw_bytes = None
            if raw_bytes is None and isinstance(g.get("bytes"), (bytes, bytearray)):
                raw_bytes = bytes(g["bytes"])
            if raw_bytes is None and isinstance(g.get("inline"), str) and g["inline"]:
                try:
                    raw_bytes = base64.b64decode(g["inline"])
                except Exception:
                    raw_bytes = None
            if raw_bytes is None and runner is not None and hasattr(runner, "get_graph"):
                try:
                    fetched = runner.get_graph(ref)
                    if isinstance(fetched, dict) and isinstance(fetched.get("bytes"), (bytes, bytearray)):
                        raw_bytes = bytes(fetched["bytes"])
                except Exception:
                    raw_bytes = None
            if raw_bytes is None:
                try:
                    from stata_code.core import _refs

                    payload = _refs.get(ref)
                    if isinstance(payload, (bytes, bytearray)):
                        raw_bytes = bytes(payload)
                    elif isinstance(payload, dict) and isinstance(payload.get("bytes"), (bytes, bytearray)):
                        raw_bytes = bytes(payload["bytes"])
                except Exception:
                    raw_bytes = None

            rel_path: str | None = None
            if raw_bytes is not None:
                graphs_dir.mkdir(parents=True, exist_ok=True)
                safe_name = _SAFE_FILENAME_RE.sub("_", name).strip("_") or f"graph_{idx}"
                dest = graphs_dir / f"{idx:02d}_{safe_name}.{ext}"
                dest.write_bytes(raw_bytes)
                try:
                    rel_path = to_stata_posix_path(dest.relative_to(outputs_root))
                except ValueError:
                    rel_path = to_stata_posix_path(dest)

            entry = {
                "ref": ref,
                "name": name,
                "format": ext,
                "path": rel_path,
                "width": g.get("width"),
                "height": g.get("height"),
            }
            self._artifacts.put(
                ref,
                {
                    "name": name,
                    "format": ext,
                    "mimeType": f"image/{'svg+xml' if ext == 'svg' else ext}",
                    "path": rel_path,
                    "width": g.get("width"),
                    "height": g.get("height"),
                },
            )
            exported.append(entry)

        return exported


# ─────────────────────────────────────────────────────────────────────────────
# CLI 入口（python -m killstata_econometrics_engine.stata_bridge --probe）
# ─────────────────────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="killstata_econometrics_engine.stata_bridge",
        description="Kausal built-in Stata probe & bridge CLI",
    )
    parser.add_argument(
        "--probe",
        action="store_true",
        help="Run fast read-only local Stata installation probe and emit single-line JSON.",
    )
    parser.add_argument(
        "--stata-path",
        dest="stata_path",
        default=None,
        help="Optional custom Stata installation directory or executable path.",
    )
    args = parser.parse_args(argv)

    if args.probe:
        result = probe_stata_installation(args.stata_path)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0

    parser.print_help(sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
