"""Kausal 内置 R (Rscript) MCP 桥接层：只读探测、安全护栏、无状态包装执行与产物缓存。"""

from __future__ import annotations

import argparse
import csv
from dataclasses import dataclass
import glob
import json
import os
from pathlib import Path
import platform
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile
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
ENV_CUSTOM_R_PATH = "KAUSAL_R_PATH"

POLICY_RC = -4
R_NOT_FOUND_RC = -10
ARTIFACT_NOT_FOUND_RC = -11
INVALID_REQUEST_RC = -12
TIMEOUT_RC = -13

_PROBE_TIMEOUT_S = 2.5
_LOG_TRUNCATE_LINES = 80
_LOG_TRUNCATE_BYTES = 12 * 1024
_LOG_HEAD_LINES = 30
_LOG_TAIL_LINES = 30

_ILLEGAL_PATH_CHARS_RE = re.compile(r"[\r\n\0]")
_WIN_DRIVE_RE = re.compile(r"^([A-Za-z]):[\\/](.*)$")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_R_VERSION_RE = re.compile(r"\b(\d+\.\d+(?:\.\d+)?)\b")
_R_IDENT_CHAR_RE = re.compile(r"[A-Za-z0-9._]")

KEY_ECONOMETRICS_PACKAGES: tuple[str, ...] = (
    "fixest",
    "lfe",
    "plm",
    "sandwich",
    "lmtest",
    "AER",
    "ivreg",
    "rdrobust",
    "did",
    "Synth",
    "haven",
    "data.table",
    "ggplot2",
    "modelsummary",
    "stargazer",
    "lavaan",
    "MatchIt",
    "grf",
)

_MAC_RSCRIPT_CANDIDATES: tuple[str, ...] = (
    "/opt/homebrew/bin/Rscript",
    "/usr/local/bin/Rscript",
    "/Library/Frameworks/R.framework/Resources/bin/Rscript",
)
_LINUX_RSCRIPT_CANDIDATES: tuple[str, ...] = (
    "/usr/bin/Rscript",
    "/usr/local/bin/Rscript",
)


def _now_epoch_ms() -> int:
    return int(time.time() * 1000)


def validate_r_path(raw_path: str) -> str:
    """校验用户传入的 R 路径不含控制字符。"""
    if not isinstance(raw_path, str):
        raise ValueError("r_path must be a string")
    if _ILLEGAL_PATH_CHARS_RE.search(raw_path):
        raise ValueError("r_path must not contain CR, LF, or NUL control characters")
    cleaned = raw_path.strip().strip('"').strip("'")
    if not cleaned:
        raise ValueError("r_path must not be empty")
    return cleaned


def to_r_posix_path(path: str | Path) -> str:
    """统一将路径转换为 R 跨平台安全的正斜杠格式。"""
    return str(path).replace("\\", "/")


# ─────────────────────────────────────────────────────────────────────────────
# 1. 纯只读快速探测（CLI --probe [--r-path <path>]）
# ─────────────────────────────────────────────────────────────────────────────


def _resolve_rscript_in_dir(target_dir: Path, *, system: str) -> Path | None:
    rel_candidates = (
        ("Rscript.exe", "bin/x64/Rscript.exe", "bin/Rscript.exe", "x64/Rscript.exe", "Rscript", "bin/Rscript")
        if system == "Windows"
        else ("Rscript", "bin/Rscript", "Resources/bin/Rscript", "Rscript.exe", "bin/x64/Rscript.exe", "bin/Rscript.exe")
    )
    for rel in rel_candidates:
        cand = target_dir / rel
        if cand.is_file():
            return cand
    return None


def _version_sort_key(path_str: str) -> tuple[int, ...]:
    m = _R_VERSION_RE.search(path_str)
    if not m:
        return (0,)
    return tuple(int(part) for part in m.group(1).split("."))


def _collect_default_rscript_candidates(system: str) -> list[Path]:
    raw: list[str] = []
    if system == "Darwin":
        raw.extend(_MAC_RSCRIPT_CANDIDATES)
    elif system == "Windows":
        for base in (r"C:\Program Files\R", r"C:\Program Files (x86)\R"):
            for pattern in (
                os.path.join(base, "R-*", "bin", "x64", "Rscript.exe"),
                os.path.join(base, "R-*", "bin", "Rscript.exe"),
            ):
                try:
                    hits = sorted(glob.glob(pattern), key=_version_sort_key, reverse=True)
                    raw.extend(hits)
                except OSError:
                    pass
    else:
        raw.extend(_LINUX_RSCRIPT_CANDIDATES)

    seen: set[str] = set()
    out: list[Path] = []
    for item in raw:
        if item not in seen:
            seen.add(item)
            out.append(Path(item))
    return out


def _run_rscript_version(rscript_exe: Path, *, timeout_s: float = _PROBE_TIMEOUT_S) -> tuple[bool, str | None, str | None]:
    """运行 `Rscript --version`，返回 (ok, version_str, error_reason)。"""
    try:
        proc = subprocess.run(
            [str(rscript_exe), "--version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return False, None, f"Rscript --version timed out after {timeout_s}s: {rscript_exe}"
    except OSError as exc:
        return False, None, f"Failed to execute Rscript ({rscript_exe}): {exc}"

    combined = f"{proc.stdout or ''}\n{proc.stderr or ''}".strip()
    if proc.returncode != 0 and not combined:
        return False, None, f"Rscript --version exited with code {proc.returncode}: {rscript_exe}"
    m = _R_VERSION_RE.search(combined)
    version = m.group(1) if m else None
    if proc.returncode != 0 and version is None:
        return False, None, f"Rscript --version failed (rc={proc.returncode}): {combined[:200]}"
    return True, version, None


def probe_r_installation(
    custom_r_path: str | None = None,
    *,
    platform_system: str | None = None,
    search_candidates: list[str | Path] | None = None,
    check_path_cli: bool = True,
    version_runner: Callable[[Path], tuple[bool, str | None, str | None]] | None = None,
) -> dict[str, Any]:
    """纯只读探测本机 R (Rscript) 安装，返回严格匹配 BuiltinRProbeResult 的字典。"""
    checked_at = _now_epoch_ms()
    system = platform_system or platform.system()
    run_version = version_runner or _run_rscript_version

    raw_custom = custom_r_path if custom_r_path is not None else os.environ.get(ENV_CUSTOM_R_PATH)
    if raw_custom is not None and raw_custom != "":
        try:
            cleaned = validate_r_path(raw_custom)
        except ValueError as exc:
            return {
                "available": False,
                "reason": str(exc),
                "checkedAt": checked_at,
            }
        target = Path(cleaned).expanduser()
        if not target.exists():
            return {
                "available": False,
                "reason": f"Configured R path does not exist: {cleaned}",
                "checkedAt": checked_at,
            }
        exe = target if target.is_file() else _resolve_rscript_in_dir(target, system=system)
        if exe is None:
            return {
                "available": False,
                "reason": f"No Rscript executable found under: {cleaned}",
                "checkedAt": checked_at,
            }
        ok, version, err = run_version(exe)
        if not ok:
            return {
                "available": False,
                "reason": err or f"Rscript verification failed: {exe}",
                "checkedAt": checked_at,
            }
        res: dict[str, Any] = {
            "available": True,
            "rscriptPath": str(exe),
            "checkedAt": checked_at,
        }
        if version:
            res["version"] = version
        return res

    # 无显式自定义路径：扫描平台默认位置 + PATH
    candidates: list[Path] = (
        [Path(c) for c in search_candidates]
        if search_candidates is not None
        else _collect_default_rscript_candidates(system)
    )
    if check_path_cli:
        which_names = ("Rscript.exe", "Rscript") if system == "Windows" else ("Rscript",)
        for name in which_names:
            found = shutil.which(name)
            if found:
                p = Path(found)
                if p not in candidates:
                    candidates.append(p)

    last_err: str | None = None
    for cand in candidates:
        if not cand.exists():
            continue
        exe = cand if cand.is_file() else _resolve_rscript_in_dir(cand, system=system)
        if exe is None:
            continue
        ok, version, err = run_version(exe)
        if ok:
            out: dict[str, Any] = {
                "available": True,
                "rscriptPath": str(exe),
                "checkedAt": checked_at,
            }
            if version:
                out["version"] = version
            return out
        last_err = err

    return {
        "available": False,
        "reason": last_err or "No local R (Rscript) installation detected.",
        "checkedAt": checked_at,
    }


# ─────────────────────────────────────────────────────────────────────────────
# 2. 跨平台路径归一化与工作区边界校验（无条件 Path.resolve(strict=False)）
# ─────────────────────────────────────────────────────────────────────────────


def _strip_r_quotes(raw: str) -> str:
    val = raw.strip()
    if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
        inner = val[1:-1]
        # 处理 R 字符串中的常见转义（如 \\ 与 \" 与 \'）
        inner = inner.replace("\\\\", "\\").replace('\\"', '"').replace("\\'", "'")
        return inner
    return val


def _to_canonical_posix(raw_path: str, base_dir: str | None = None) -> tuple[str, bool]:
    """将 POSIX 或 Windows 路径归一化为规范正斜杠路径，返回 (canonical_path, case_insensitive)。"""
    cleaned = _strip_r_quotes(raw_path)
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


def _is_within_dir(target_raw: str, root_raw: str, base_dir: str | None = None) -> bool:
    """判断 target_raw（相对/绝对/Windows/symlink 路径）是否落在 root_raw 目录内。"""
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


# ─────────────────────────────────────────────────────────────────────────────
# 3. R 词法扫描、静态命令拦截与原始数据只读保护
# ─────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class GuardViolation:
    rule: str
    command: str
    line_number: int
    line_text: str
    target_path: str | None
    reason: str


@dataclass(frozen=True)
class _RCall:
    full_name: str
    namespace: str | None
    short_name: str
    args_text: str
    line_number: int
    line_text: str


_BLOCKED_R_SHORT_FUNCTIONS: frozenset[str] = frozenset(
    {
        # OS / shell / 管道
        "system",
        "system2",
        "shell",
        "shell.exec",
        "pipe",
        "fifo",
        # 文件删除 / 改名 / 权限
        "unlink",
        "file.remove",
        "file.rename",
        "file.symlink",
        "file.link",
        "Sys.chmod",
        # 在线装包 / 网络下载
        "install.packages",
        "update.packages",
        "remove.packages",
        "download.file",
        "download.packages",
    }
)

_BLOCKED_R_QUALIFIED_EXACT: frozenset[str] = frozenset(
    {
        "BiocManager::install",
        "devtools::install",
        "remotes::install",
        "processx::run",
        "processx::process",
        "sys::exec_wait",
        "sys::exec_background",
        "sys::exec_internal",
        "fs::file_delete",
        "fs::dir_delete",
        "fs::file_move",
        "renv::install",
        "renv::restore",
        "curl::curl_download",
    }
)

# 写入函数签名映射：(可接受的具名参数集合, 位置参数 0-based 索引或 None)
_WRITE_FUNC_SPECS: dict[str, tuple[tuple[str, ...], int | None]] = {
    # 数据写出（第 2 个位置参数或 file=/path=）
    "write.csv": (("file",), 1),
    "write.csv2": (("file",), 1),
    "write.table": (("file",), 1),
    "write.delim": (("file",), 1),
    "write_csv": (("file", "path"), 1),
    "write_csv2": (("file", "path"), 1),
    "write_tsv": (("file", "path"), 1),
    "write_delim": (("file", "path"), 1),
    "write_excel_csv": (("file", "path"), 1),
    "fwrite": (("file",), 1),
    "saveRDS": (("file",), 1),
    "write_rds": (("file", "path"), 1),
    "write_dta": (("path", "file"), 1),
    "write_sav": (("path", "file"), 1),
    "write_sas": (("path", "file"), 1),
    "write_xpt": (("path", "file"), 1),
    "write_parquet": (("sink", "file", "path"), 1),
    "write_feather": (("sink", "file", "path"), 1),
    "write.xlsx": (("file",), 1),
    "write_xlsx": (("path", "file"), 1),
    "writeLines": (("con", "file"), 1),
    "writeChar": (("con", "file"), 1),
    "writeBin": (("con", "file"), 1),
    "dput": (("file",), 1),
    "dump": (("file",), 1),
    # save / save.image
    "save": (("file",), None),
    "save.image": (("file",), 0),
    # 图形设备与 ggsave
    "ggsave": (("filename", "file"), 0),
    "png": (("filename", "file"), 0),
    "pdf": (("file", "filename"), 0),
    "jpeg": (("filename", "file"), 0),
    "tiff": (("filename", "file"), 0),
    "bmp": (("filename", "file"), 0),
    "svg": (("filename", "file"), 0),
    "postscript": (("file", "filename"), 0),
    "cairo_pdf": (("filename", "file"), 0),
    "cairo_ps": (("filename", "file"), 0),
    # sink / cat / 文件复制与创建
    "sink": (("file",), 0),
    "cat": (("file",), None),
    "file.copy": (("to",), 1),
    "file.append": (("file1",), 0),
    "file.create": ((), 0),
    "dir.create": (("path",), 0),
}


def _strip_r_comments(code: str) -> str:
    """将 R 字符串外的 # 注释替换为空格，严格保留换行符与字符偏移以维持 1-based 行号。"""
    normalized = code.replace("\r\n", "\n").replace("\r", "\n")
    out: list[str] = []
    i = 0
    n = len(normalized)
    in_quote: str | None = None
    while i < n:
        ch = normalized[i]
        if in_quote is not None:
            out.append(ch)
            if ch == "\\" and i + 1 < n and in_quote in {"'", '"'}:
                out.append(normalized[i + 1])
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in {"'", '"', "`"}:
            in_quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "#":
            while i < n and normalized[i] != "\n":
                out.append(" ")
                i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _find_matching_paren(text: str, open_idx: int) -> int:
    """从 open_idx ('(') 出发找到配对的 ')' 索引；未闭合返回 len(text)。"""
    depth = 0
    i = open_idx
    n = len(text)
    in_quote: str | None = None
    while i < n:
        ch = text[i]
        if in_quote is not None:
            if ch == "\\" and i + 1 < n and in_quote in {"'", '"'}:
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in {"'", '"', "`"}:
            in_quote = ch
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return n


def _iter_r_calls(code: str) -> list[_RCall]:
    """扫描 R 代码中的全部函数调用（含嵌套与跨行调用），保留真实 1-based 行号。"""
    clean = _strip_r_comments(code)
    orig_lines = code.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    calls: list[_RCall] = []

    i = 0
    n = len(clean)
    in_quote: str | None = None
    line_num = 1

    while i < n:
        ch = clean[i]
        if ch == "\n":
            line_num += 1
            i += 1
            continue
        if in_quote is not None:
            if ch == "\\" and i + 1 < n and in_quote in {"'", '"'}:
                if clean[i + 1] == "\n":
                    line_num += 1
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch == "`":
            # 反引号包裹的函数名调用，例如 `system`("id")
            end_bt = clean.find("`", i + 1)
            if end_bt != -1:
                bt_name = clean[i + 1 : end_bt].strip()
                k = end_bt + 1
                while k < n and clean[k] in {" ", "\t"}:
                    k += 1
                if k < n and clean[k] == "(" and bt_name:
                    close_idx = _find_matching_paren(clean, k)
                    args_text = clean[k + 1 : close_idx]
                    line_text = orig_lines[line_num - 1].strip() if 1 <= line_num <= len(orig_lines) else ""
                    ns: str | None = None
                    short = bt_name
                    if ":::" in bt_name:
                        ns, short = bt_name.split(":::", 1)
                    elif "::" in bt_name:
                        ns, short = bt_name.split("::", 1)
                    full_name = f"{ns}::{short}" if ns else short
                    calls.append(
                        _RCall(
                            full_name=full_name,
                            namespace=ns,
                            short_name=short,
                            args_text=args_text,
                            line_number=line_num,
                            line_text=line_text,
                        )
                    )
                line_num += clean[i : end_bt + 1].count("\n")
                i = end_bt + 1
                continue
            in_quote = ch
            i += 1
            continue
        if ch in {"'", '"'}:
            in_quote = ch
            i += 1
            continue

        # 尝试匹配函数名 [ns::[:] ]ident（支持 :: 后空白/换行与反引号函数名，如 processx::`run` 或 fs::\nfile_delete）
        if ch.isalpha() or ch == ".":
            start = i
            j = i
            while j < n and _R_IDENT_CHAR_RE.match(clean[j]):
                j += 1
            ns: str | None = None
            short = clean[start:j]
            call_line = line_num

            # 检查 :: 或 :::
            j_op = j
            while j_op < n and clean[j_op] in {" ", "\t", "\n"}:
                j_op += 1
            if j_op + 1 < n and clean[j_op : j_op + 2] == "::":
                ns = short
                j = j_op + 2
                if j < n and clean[j] == ":":
                    j += 1
                while j < n and clean[j] in {" ", "\t", "\n"}:
                    j += 1
                if j < n and clean[j] == "`":
                    end_bt = clean.find("`", j + 1)
                    if end_bt != -1:
                        short = clean[j + 1 : end_bt].strip()
                        j = end_bt + 1
                    else:
                        short = ""
                else:
                    short_start = j
                    while j < n and _R_IDENT_CHAR_RE.match(clean[j]):
                        j += 1
                    short = clean[short_start:j]
            full_name = f"{ns}::{short}" if ns else short

            # 跳过标识符与 '(' 之间的空白与换行
            k = j
            while k < n and clean[k] in {" ", "\t", "\n"}:
                k += 1
            if k < n and clean[k] == "(" and short:
                # 排除函数定义前的关键字（if / for / while / function）
                if short not in {"if", "for", "while", "function", "repeat"} or ns is not None:
                    close_idx = _find_matching_paren(clean, k)
                    args_text = clean[k + 1 : close_idx]
                    line_text = orig_lines[call_line - 1].strip() if 1 <= call_line <= len(orig_lines) else ""
                    calls.append(
                        _RCall(
                            full_name=full_name,
                            namespace=ns,
                            short_name=short,
                            args_text=args_text,
                            line_number=call_line,
                            line_text=line_text,
                        )
                    )
            line_num += clean[i:j].count("\n")
            i = j
            continue

        i += 1

    return calls


def _split_r_args(args_text: str) -> list[tuple[str | None, str]]:
    """按顶层逗号拆分 R 调用参数，返回 [(param_name_or_None, expr_text), ...]。"""
    parts: list[str] = []
    buf: list[str] = []
    depth_paren = 0
    depth_brack = 0
    depth_brace = 0
    in_quote: str | None = None
    i = 0
    n = len(args_text)
    while i < n:
        ch = args_text[i]
        if in_quote is not None:
            buf.append(ch)
            if ch == "\\" and i + 1 < n and in_quote in {"'", '"'}:
                buf.append(args_text[i + 1])
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in {"'", '"', "`"}:
            in_quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch == "(":
            depth_paren += 1
        elif ch == ")":
            depth_paren = max(0, depth_paren - 1)
        elif ch == "[":
            depth_brack += 1
        elif ch == "]":
            depth_brack = max(0, depth_brack - 1)
        elif ch == "{":
            depth_brace += 1
        elif ch == "}":
            depth_brace = max(0, depth_brace - 1)
        elif ch == "," and depth_paren == 0 and depth_brack == 0 and depth_brace == 0:
            parts.append("".join(buf).strip())
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)

    parsed: list[tuple[str | None, str]] = []
    for part in parts:
        if not part:
            continue
        # 检测顶层 name = expr（排除 == / != / <= / >=）
        m = re.match(r"^([A-Za-z.][A-Za-z0-9._]*)\s*=(?!=)\s*(.*)$", part, re.DOTALL)
        if m:
            parsed.append((m.group(1), m.group(2).strip()))
        else:
            parsed.append((None, part))
    return parsed


def _extract_r_string_expr(expr: str) -> str | None:
    """从简单 R 字符串字面量或 file.path(...)/paste0(...) 字面量中提取路径文本。"""
    val = expr.strip()
    if not val:
        return None
    if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
        # 确认中间没有未转义的同种引号（避免把 "a" + "b" 误当作单字面量）
        q = val[0]
        i = 1
        while i < len(val) - 1:
            if val[i] == "\\":
                i += 2
                continue
            if val[i] == q:
                return None
            i += 1
        return _strip_r_quotes(val)

    # 支持 file.path("..", "inputs", "a.csv")
    m_fp = re.match(r"^(?:base::)?file\.path\s*\((.*)\)$", val, re.DOTALL)
    if m_fp:
        sub_args = _split_r_args(m_fp.group(1))
        segs: list[str] = []
        for pname, pval in sub_args:
            if pname is not None:
                continue
            s = _extract_r_string_expr(pval)
            if s is None:
                return None
            segs.append(s)
        return "/".join(segs) if segs else None

    # 支持 paste0("../inputs/", "a.csv")
    m_p0 = re.match(r"^(?:base::)?paste0\s*\((.*)\)$", val, re.DOTALL)
    if m_p0:
        sub_args = _split_r_args(m_p0.group(1))
        segs = []
        for pname, pval in sub_args:
            if pname is not None:
                continue
            s = _extract_r_string_expr(pval)
            if s is None:
                return None
            segs.append(s)
        return "".join(segs) if segs else None

    return None


def _is_blocked_r_function(full_name: str, namespace: str | None, short_name: str) -> bool:
    if short_name in _BLOCKED_R_SHORT_FUNCTIONS:
        return True
    if full_name in _BLOCKED_R_QUALIFIED_EXACT:
        return True
    if namespace == "pak":
        return True
    if namespace in {"remotes", "devtools"} and short_name.startswith("install_"):
        return True
    return False


def _extract_target_arg(
    args: list[tuple[str | None, str]],
    *,
    named_keys: tuple[str, ...],
    pos_index: int | None,
) -> str | None:
    for pname, pval in args:
        if pname in named_keys:
            return _extract_r_string_expr(pval)
    if pos_index is not None:
        pos_vals = [pval for pname, pval in args if pname is None]
        if pos_index < len(pos_vals):
            return _extract_r_string_expr(pos_vals[pos_index])
    return None


def scan_r_command_policy(code: str) -> list[GuardViolation]:
    """静态扫描 R 代码，拦截 OS 命令、删改文件、在线装包、eval(parse) 与 do.call 绕过。"""
    violations: list[GuardViolation] = []
    for call in _iter_r_calls(code):
        # 1. 直接命中的危险函数
        if _is_blocked_r_function(call.full_name, call.namespace, call.short_name):
            violations.append(
                GuardViolation(
                    rule="command-policy",
                    command=call.full_name,
                    line_number=call.line_number,
                    line_text=call.line_text,
                    target_path=None,
                    reason=(
                        f"Blocked R call `{call.full_name}(...)`: OS execution, file deletion/renaming, "
                        "network downloads, and runtime package installation are prohibited in Kausal."
                    ),
                )
            )
            continue

        # 2. eval(parse(...)) / evalq(parse(...)) / eval(str2lang(...))
        if call.short_name in {"eval", "evalq", "eval.parent"}:
            if re.search(r"\b(?:base::)?(?:parse|str2lang|str2expression)\s*\(", call.args_text):
                violations.append(
                    GuardViolation(
                        rule="command-policy",
                        command=f"{call.full_name}(parse(...))",
                        line_number=call.line_number,
                        line_text=call.line_text,
                        target_path=None,
                        reason=(
                            f"Blocked dynamic code evaluation `{call.full_name}(parse(...))`: "
                            "dynamic parsing and execution of arbitrary strings is prohibited."
                        ),
                    )
                )
                continue

        # 3. do.call("system", ...) / do.call(args=..., what="system") / get(x="system") / match.fun(FUN="system")
        if call.short_name in {"do.call", "get", "match.fun"}:
            args = _split_r_args(call.args_text)
            if args:
                named_fn_keys = {
                    "do.call": ("what",),
                    "get": ("x",),
                    "match.fun": ("FUN",),
                }[call.short_name]
                first_expr: str | None = None
                for pname, pval in args:
                    if pname in named_fn_keys:
                        first_expr = pval.strip()
                        break
                if first_expr is None:
                    for pname, pval in args:
                        if pname is None:
                            first_expr = pval.strip()
                            break
                if first_expr:
                    target_fn = _extract_r_string_expr(first_expr) or first_expr
                    target_fn = re.sub(r"\s+", "", target_fn).replace("`", "").strip()
                    ns: str | None = None
                    short = target_fn
                    if ":::" in target_fn:
                        ns, short = target_fn.split(":::", 1)
                    elif "::" in target_fn:
                        ns, short = target_fn.split("::", 1)
                    full = f"{ns}::{short}" if ns else short
                    if _is_blocked_r_function(full, ns, short):
                        violations.append(
                            GuardViolation(
                                rule="command-policy",
                                command=f"{call.full_name}({target_fn})",
                                line_number=call.line_number,
                                line_text=call.line_text,
                                target_path=None,
                                reason=(
                                    f"Blocked indirect invocation `{call.full_name}({target_fn!r})` "
                                    f"targeting prohibited function `{full}`."
                                ),
                            )
                        )
                        continue

    return violations


def scan_r_readonly_violations(
    code: str,
    *,
    protected_dirs: list[str],
    working_dir: str | None = None,
) -> list[GuardViolation]:
    """静态扫描 R 代码，动态追踪 setwd(...) 并拦截向受保护目录（inputs/sourceDir）的写入。"""
    active_protected = [d for d in protected_dirs if d and d.strip()]
    if not active_protected:
        return []

    violations: list[GuardViolation] = []
    current_dir: str | None = working_dir

    for call in _iter_r_calls(code):
        args = _split_r_args(call.args_text)

        # 动态追踪 setwd(...)，若切入受保护目录直接阻断
        if call.short_name == "setwd":
            dir_arg = _extract_target_arg(args, named_keys=("dir",), pos_index=0)
            if dir_arg:
                for pdir in active_protected:
                    if _is_within_dir(dir_arg, pdir, base_dir=current_dir):
                        violations.append(
                            GuardViolation(
                                rule="readonly-input-protection",
                                command="setwd",
                                line_number=call.line_number,
                                line_text=call.line_text,
                                target_path=dir_arg,
                                reason=(
                                    f"`setwd({dir_arg!r})` enters read-only directory ({pdir}). "
                                    "Keep working directory under outputs/ and read inputs by path."
                                ),
                            )
                        )
                        break
                resolved_cd, _ = _to_canonical_posix(dir_arg, base_dir=current_dir)
                if resolved_cd:
                    current_dir = resolved_cd
            continue

        # 特殊处理 file(description, open = "w" | "a" | "+")
        if call.short_name == "file":
            open_mode = _extract_target_arg(args, named_keys=("open",), pos_index=1)
            if open_mode and any(ch in open_mode for ch in ("w", "a", "+")):
                target = _extract_target_arg(args, named_keys=("description",), pos_index=0)
                if target:
                    for pdir in active_protected:
                        if _is_within_dir(target, pdir, base_dir=current_dir):
                            violations.append(
                                GuardViolation(
                                    rule="readonly-input-protection",
                                    command="file",
                                    line_number=call.line_number,
                                    line_text=call.line_text,
                                    target_path=target,
                                    reason=(
                                        f"`file({target!r}, open={open_mode!r})` opens a writable handle in "
                                        f"read-only directory ({pdir}). Write outputs under outputs/r/ instead."
                                    ),
                                )
                            )
                            break
            continue

        spec = _WRITE_FUNC_SPECS.get(call.short_name)
        if spec is None:
            continue
        named_keys, pos_index = spec
        targets: list[str] = []
        if call.short_name == "file.copy":
            # file.copy(from, to, ...): 避免把只读源路径 from 误判为写入目标
            to_named = _extract_target_arg(args, named_keys=("to",), pos_index=None)
            if to_named:
                targets.append(to_named)
            else:
                has_named_from = any(pname == "from" for pname, _ in args)
                pos_vals = [pval for pname, pval in args if pname is None]
                to_idx = 0 if has_named_from else 1
                if to_idx < len(pos_vals):
                    t = _extract_r_string_expr(pos_vals[to_idx])
                    if t:
                        targets.append(t)
        elif call.short_name == "file.create":
            for pname, pval in args:
                if pname is None:
                    t = _extract_r_string_expr(pval)
                    if t:
                        targets.append(t)
        else:
            # 收集全部具名目标参数及全部位置字符串路径（防具名首参+位置路径混写绕过）
            for pname, pval in args:
                if pname in named_keys:
                    t = _extract_r_string_expr(pval)
                    if t:
                        targets.append(t)
            if pos_index is not None:
                for pname, pval in args:
                    if pname is None:
                        t = _extract_r_string_expr(pval)
                        if t:
                            targets.append(t)

        for target in targets:
            if not target.strip():
                continue
            for pdir in active_protected:
                if _is_within_dir(target, pdir, base_dir=current_dir):
                    violations.append(
                        GuardViolation(
                            rule="readonly-input-protection",
                            command=call.full_name,
                            line_number=call.line_number,
                            line_text=call.line_text,
                            target_path=target,
                            reason=(
                                f"`{call.full_name}` targets read-only directory ({pdir}): {target!r}. "
                                "Original input/source data is strictly read-only; write outputs under outputs/r/."
                            ),
                        )
                    )
                    break

    return violations


def _extract_source_targets(code: str) -> list[tuple[int, str, str]]:
    """提取 R 代码中 `source(...)` 的 (line_number, line_text, target_path)。"""
    hits: list[tuple[int, str, str]] = []
    for call in _iter_r_calls(code):
        if call.short_name == "source":
            args = _split_r_args(call.args_text)
            target = _extract_target_arg(args, named_keys=("file",), pos_index=0)
            if target:
                hits.append((call.line_number, call.line_text, target))
    return hits


def _lint_r_syntax(code: str) -> list[dict[str, Any]]:
    """纯 Python 轻量 R 语法检查：未闭合字符串、括号/花括号/方括号不匹配（带真实 1-based 行号）。"""
    findings: list[dict[str, Any]] = []
    normalized = code.replace("\r\n", "\n").replace("\r", "\n")
    stack: list[tuple[str, int]] = []
    matching = {")": "(", "]": "[", "}": "{"}
    in_quote: str | None = None
    quote_line = 1
    line = 1
    i = 0
    n = len(normalized)

    while i < n:
        ch = normalized[i]
        if ch == "\n":
            line += 1
            i += 1
            continue
        if in_quote is not None:
            if ch == "\\" and i + 1 < n and in_quote in {"'", '"'}:
                if normalized[i + 1] == "\n":
                    line += 1
                i += 2
                continue
            if ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch == "#":
            while i < n and normalized[i] != "\n":
                i += 1
            continue
        if ch in {"'", '"', "`"}:
            in_quote = ch
            quote_line = line
            i += 1
            continue
        if ch in {"(", "[", "{"}:
            stack.append((ch, line))
        elif ch in {")", "]", "}"}:
            expected = matching[ch]
            if not stack or stack[-1][0] != expected:
                findings.append(
                    {
                        "rule": "unbalanced-delimiters",
                        "severity": "error",
                        "line": line,
                        "message": f"Unexpected closing delimiter `{ch}` at line {line}.",
                    }
                )
            else:
                stack.pop()
        i += 1

    if in_quote is not None:
        findings.append(
            {
                "rule": "unterminated-string",
                "severity": "error",
                "line": quote_line,
                "message": f"Unterminated {in_quote}...{in_quote} literal starting at line {quote_line}.",
            }
        )
    for open_ch, open_line in stack:
        findings.append(
            {
                "rule": "unbalanced-delimiters",
                "severity": "error",
                "line": open_line,
                "message": f"Unclosed `{open_ch}` opened at line {open_line}.",
            }
        )
    return findings


# ─────────────────────────────────────────────────────────────────────────────
# 4. 产物引用缓存（大日志 / 图表元信息）
# ─────────────────────────────────────────────────────────────────────────────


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


# ─────────────────────────────────────────────────────────────────────────────
# 5. 轻量 R 包装器模板（零第三方 R 包依赖：无头 PNG 设备 + 回归模型摘要提取）
# ─────────────────────────────────────────────────────────────────────────────

_R_WRAPPER_TEMPLATE = r"""# Kausal built-in R stateless wrapper (zero external package dependencies)
.kausal_workdir <- __WORKDIR__
.kausal_user_script <- __USER_SCRIPT__
.kausal_graphs_dir <- __GRAPHS_DIR__
.kausal_summary_out <- __SUMMARY_OUT__

try(setwd(.kausal_workdir), silent = TRUE)

.kausal_dev_opened <- FALSE
tryCatch({
  dir.create(.kausal_graphs_dir, recursive = TRUE, showWarnings = FALSE)
  .kausal_png_pattern <- file.path(.kausal_graphs_dir, "plot_%02d.png")
  .kausal_dev_opened <- tryCatch({
    grDevices::png(filename = .kausal_png_pattern, width = 1200, height = 800, res = 144, type = "cairo")
    TRUE
  }, error = function(e) {
    tryCatch({
      grDevices::png(filename = .kausal_png_pattern, width = 1200, height = 800, res = 144)
      TRUE
    }, error = function(e2) FALSE)
  })
}, error = function(e) {})

.kausal_json_escape <- function(s) {
  s <- as.character(s)[1]
  s <- gsub("\\\\", "\\\\\\\\", s)
  s <- gsub("\"", "\\\\\"", s)
  s <- gsub("\n", "\\\\n", s, fixed = TRUE)
  s <- gsub("\r", "\\\\r", s, fixed = TRUE)
  s <- gsub("\t", "\\\\t", s, fixed = TRUE)
  paste0("\"", s, "\"")
}

.kausal_json_num <- function(x) {
  if (is.null(x) || length(x) == 0 || is.na(x[1]) || !is.finite(as.numeric(x[1]))) {
    return("null")
  }
  formatC(as.numeric(x[1]), digits = 12, format = "g")
}

.kausal_extract_model <- function(name, obj) {
  cls <- class(obj)
  known <- c("lm", "glm", "fixest", "felm", "ivreg", "iv_robust", "lm_robust", "plm", "rdrobust", "lavaan", "nls", "rq", "coxph")
  if (!any(cls %in% known)) return(NULL)
  tryCatch({
    n_obs <- tryCatch(as.integer(stats::nobs(obj)), error = function(e) {
      if (!is.null(obj$nobs)) as.integer(obj$nobs[1]) else if (!is.null(obj$N)) as.integer(sum(obj$N)) else NA_integer_
    })
    r2 <- NA_real_
    adj_r2 <- NA_real_
    coef_mat <- NULL

    if ("rdrobust" %in% cls) {
      rn <- rownames(obj$coef)
      if (is.null(rn)) rn <- paste0("est_", seq_len(length(obj$coef)))
      coef_mat <- cbind(
        as.numeric(obj$coef),
        as.numeric(obj$se),
        as.numeric(obj$z),
        as.numeric(obj$pv)
      )
      rownames(coef_mat) <- rn
    } else if ("lavaan" %in% cls) {
      pe <- tryCatch(lavaan::parameterEstimates(obj), error = function(e) NULL)
      if (!is.null(pe) && nrow(pe) > 0) {
        rn <- paste0(pe$lhs, pe$op, pe$rhs)
        coef_mat <- cbind(as.numeric(pe$est), as.numeric(pe$se), as.numeric(pe$z), as.numeric(pe$pvalue))
        rownames(coef_mat) <- rn
      }
    } else {
      sm <- tryCatch(summary(obj), error = function(e) NULL)
      if (!is.null(sm)) {
        if (!is.null(sm$r.squared)) r2 <- as.numeric(sm$r.squared[1])
        if (!is.null(sm$adj.r.squared)) adj_r2 <- as.numeric(sm$adj.r.squared[1])
        if (!is.null(sm$coeftable)) {
          coef_mat <- sm$coeftable
        } else if (!is.null(sm$coefficients) && is.matrix(sm$coefficients)) {
          coef_mat <- sm$coefficients
        }
      }
      if (is.null(coef_mat) && !is.null(obj$coeftable) && is.matrix(obj$coeftable)) {
        coef_mat <- obj$coeftable
      }
      if (is.na(r2) && "fixest" %in% cls) {
        r2 <- tryCatch(as.numeric(fixest::r2(obj, type = "r2")[1]), error = function(e) NA_real_)
        adj_r2 <- tryCatch(as.numeric(fixest::r2(obj, type = "ar2")[1]), error = function(e) NA_real_)
      }
    }

    coefs_json <- "[]"
    if (!is.null(coef_mat) && is.matrix(coef_mat) && nrow(coef_mat) > 0) {
      rn <- rownames(coef_mat)
      if (is.null(rn)) rn <- paste0("term_", seq_len(nrow(coef_mat)))
      nc <- ncol(coef_mat)
      entries <- vapply(seq_len(nrow(coef_mat)), function(i) {
        est <- if (nc >= 1) coef_mat[i, 1] else NA_real_
        se <- if (nc >= 2) coef_mat[i, 2] else NA_real_
        stat <- if (nc >= 3) coef_mat[i, 3] else NA_real_
        pv <- if (nc >= 4) coef_mat[i, 4] else NA_real_
        paste0(
          "{\"term\":", .kausal_json_escape(rn[i]),
          ",\"estimate\":", .kausal_json_num(est),
          ",\"std_error\":", .kausal_json_num(se),
          ",\"statistic\":", .kausal_json_num(stat),
          ",\"p_value\":", .kausal_json_num(pv), "}"
        )
      }, character(1))
      coefs_json <- paste0("[", paste(entries, collapse = ","), "]")
    }

    paste0(
      "{\"name\":", .kausal_json_escape(name),
      ",\"class\":", .kausal_json_escape(cls[1]),
      ",\"n_obs\":", if (is.na(n_obs)) "null" else as.character(n_obs),
      ",\"r_squared\":", .kausal_json_num(r2),
      ",\"adj_r_squared\":", .kausal_json_num(adj_r2),
      ",\"coefficients\":", coefs_json, "}"
    )
  }, error = function(e) NULL)
}

.kausal_user_err <- NULL
tryCatch({
  source(.kausal_user_script, local = .GlobalEnv, echo = FALSE)
}, error = function(e) {
  .kausal_user_err <<- conditionMessage(e)
})

if (.kausal_dev_opened) {
  try({
    if (grDevices::dev.cur() > 1L) grDevices::dev.off()
  }, silent = TRUE)
}

tryCatch({
  obj_names <- ls(envir = .GlobalEnv, all.names = FALSE)
  model_jsons <- character(0)
  for (nm in obj_names) {
    val <- get(nm, envir = .GlobalEnv)
    mj <- .kausal_extract_model(nm, val)
    if (!is.null(mj)) model_jsons <- c(model_jsons, mj)
  }
  payload <- paste0("{\"models\":[", paste(model_jsons, collapse = ","), "]}\n")
  writeLines(payload, con = .kausal_summary_out, useBytes = TRUE)
}, error = function(e) {})

if (!is.null(.kausal_user_err)) {
  message(paste0("Error: ", .kausal_user_err))
  quit(save = "no", status = 1)
}
"""


def _r_string_literal(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _build_r_wrapper_code(*, workdir: str, user_script: str, graphs_dir: str, summary_out: str) -> str:
    return (
        _R_WRAPPER_TEMPLATE.replace("__WORKDIR__", _r_string_literal(to_r_posix_path(workdir)))
        .replace("__USER_SCRIPT__", _r_string_literal(to_r_posix_path(user_script)))
        .replace("__GRAPHS_DIR__", _r_string_literal(to_r_posix_path(graphs_dir)))
        .replace("__SUMMARY_OUT__", _r_string_literal(to_r_posix_path(summary_out)))
    )


# ─────────────────────────────────────────────────────────────────────────────
# 6. 错误响应与日志截断辅助
# ─────────────────────────────────────────────────────────────────────────────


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
    r_version: str | None = None,
) -> dict[str, Any]:
    return {
        "ok": False,
        "rc": rc,
        "run_id": run_id or uuid.uuid4().hex[:12],
        "elapsed_ms": max(0, int(elapsed_ms)),
        "r": {"version": r_version},
        "models": [],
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


def _summarize_log(
    full_text: str,
    *,
    run_id: str,
    include_full_log: bool,
    artifacts: ArtifactStore,
) -> dict[str, Any]:
    normalized = full_text.replace("\r\n", "\n")
    lines = normalized.split("\n") if normalized else []
    total_lines = len(lines)
    total_bytes = len(normalized.encode("utf-8"))
    ref = f"log://{run_id}"
    artifacts.put(
        ref,
        {
            "text": normalized,
            "lines_total": total_lines,
            "bytes_total": total_bytes,
        },
    )
    need_truncate = (not include_full_log) and (
        total_lines > _LOG_TRUNCATE_LINES or total_bytes > _LOG_TRUNCATE_BYTES
    )
    if not need_truncate:
        return {
            "head": normalized,
            "tail": "",
            "lines_total": total_lines,
            "bytes_total": total_bytes,
            "truncated": False,
            "ref": ref,
        }
    return {
        "head": "\n".join(lines[:_LOG_HEAD_LINES]),
        "tail": "\n".join(lines[-_LOG_TAIL_LINES:]),
        "lines_total": total_lines,
        "bytes_total": total_bytes,
        "truncated": True,
        "ref": ref,
    }


# ─────────────────────────────────────────────────────────────────────────────
# 7. 核心桥接类 RBridge
# ─────────────────────────────────────────────────────────────────────────────


class RBridge:
    """Kausal 内置 R (Rscript) MCP 桥接层：只读探测、安全护栏、无状态执行、图表与摘要提取。"""

    def __init__(
        self,
        *,
        workspace_inputs: str | Path | None = None,
        workspace_outputs: str | Path | None = None,
        workspace_source_dir: str | Path | None = None,
        custom_r_path: str | None = None,
        probe_fn: Callable[[str | None], dict[str, Any]] | None = None,
    ) -> None:
        self._inputs_override = str(workspace_inputs) if workspace_inputs is not None else None
        self._outputs_override = str(workspace_outputs) if workspace_outputs is not None else None
        self._source_override = str(workspace_source_dir) if workspace_source_dir is not None else None
        self._custom_r_override = custom_r_path
        self._probe_fn = probe_fn or probe_r_installation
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

    @property
    def custom_r_path(self) -> str | None:
        return (
            self._custom_r_override
            if self._custom_r_override is not None
            else os.environ.get(ENV_CUSTOM_R_PATH)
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
        """校验路径合法且位于允许的工作区目录内。返回 (resolved_path, error_message)。"""
        if not isinstance(raw_path, str) or not raw_path.strip():
            return None, "File path must be a non-empty string."
        if _ILLEGAL_PATH_CHARS_RE.search(raw_path):
            return None, "File path contains illegal control characters."
        cleaned = _strip_r_quotes(raw_path)
        effective_base = base_dir or self._default_working_dir()
        allowed = self._allowed_workspace_dirs()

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
            return p.resolve(strict=False), None
        except OSError:
            return p, None

    def _scan_all_guards(
        self,
        code: str,
        *,
        working_dir: str,
        visited_files: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        """执行命令策略、原始数据只读保护及嵌套 source() 边界扫描。"""
        visited = visited_files if visited_files is not None else set()
        findings: list[dict[str, Any]] = []

        for v in scan_r_command_policy(code):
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

        for v in scan_r_readonly_violations(
            code,
            protected_dirs=self._protected_dirs(),
            working_dir=working_dir,
        ):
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

        for lineno, line_text, src_target in _extract_source_targets(code):
            resolved, err = self._resolve_allowed_file(src_target, base_dir=working_dir)
            if err is not None:
                findings.append(
                    {
                        "rule": "r-path-outside-workspace",
                        "command": "source",
                        "line": lineno,
                        "line_text": line_text,
                        "target_path": src_target,
                        "reason": err,
                    }
                )
                continue
            if resolved is not None and resolved.is_file():
                key = str(resolved)
                if key not in visited:
                    visited.add(key)
                    try:
                        nested = resolved.read_text(encoding="utf-8", errors="replace")
                        findings.extend(
                            self._scan_all_guards(nested, working_dir=working_dir, visited_files=visited)
                        )
                    except OSError:
                        pass

        return findings

    # ── 工具 1: r_info ────────────────────────────────────────────────────

    def r_info(self) -> dict[str, Any]:
        """纯只读探测本机 R (Rscript) 安装状态与工作区护栏配置。"""
        probe = self._probe_fn(self.custom_r_path)
        return {
            **probe,
            "policy": "enforce",
            "workspace": {
                "inputsConfigured": bool(self.workspace_inputs),
                "outputsConfigured": bool(self.workspace_outputs),
                "sourceConfigured": bool(self.workspace_source_dir),
            },
        }

    # ── 工具 2: r_inspect_data ────────────────────────────────────────────

    def r_inspect_data(
        self,
        path: str,
        *,
        max_vars: int = 200,
        include_value_labels: bool = True,
    ) -> dict[str, Any]:
        """只读检查工作区内数据文件：.csv/.tsv/.dta 纯 Python 读取，.rds/.RData/.rda 由 R 只读检查。"""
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
                        {"action": "Specify a dataset path inside workspace inputs, outputs, or sourceDir."}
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
                    "suggestions": [],
                },
            }

        cap = max(1, min(int(max_vars), 1000))
        suffix = resolved.suffix.lower()

        if suffix in {".csv", ".tsv"}:
            return self._inspect_delimited(resolved, delimiter="\t" if suffix == ".tsv" else ",", cap=cap)
        if suffix == ".dta":
            return self._inspect_dta(resolved, cap=cap, include_value_labels=include_value_labels)
        if suffix in {".rds", ".rdata", ".rda"}:
            return self._inspect_r_binary(resolved, fmt=suffix.lstrip("."), cap=cap)

        return {
            "ok": False,
            "error": {
                "kind": "invalid_request",
                "rc": INVALID_REQUEST_RC,
                "rc_label": "invalid_request",
                "message": (
                    f"r_inspect_data supports .csv, .tsv, .dta, .rds, .RData, .rda; "
                    f"got {resolved.suffix or '<no extension>'}."
                ),
                "suggestions": [],
            },
        }

    def _inspect_delimited(self, resolved: Path, *, delimiter: str, cap: int) -> dict[str, Any]:
        try:
            with resolved.open("r", encoding="utf-8-sig", errors="replace", newline="") as fh:
                reader = csv.reader(fh, delimiter=delimiter)
                header = next(reader, None)
                if header is None:
                    return {
                        "ok": True,
                        "path": to_r_posix_path(resolved),
                        "format": "tsv" if delimiter == "\t" else "csv",
                        "n_obs": 0,
                        "n_vars": 0,
                        "truncated": False,
                        "variables": [],
                    }
                sample_rows: list[list[str]] = []
                n_obs = 0
                for row in reader:
                    n_obs += 1
                    if len(sample_rows) < 50:
                        sample_rows.append(row)
        except OSError as exc:
            return {
                "ok": False,
                "error": {
                    "kind": "io_error",
                    "rc": -1,
                    "rc_label": "io_error",
                    "message": f"Failed to read delimited file: {exc}",
                    "suggestions": [],
                },
            }

        variables: list[dict[str, Any]] = []
        for idx, name in enumerate(header[:cap]):
            non_empty = [r[idx].strip() for r in sample_rows if idx < len(r) and r[idx].strip() != ""]
            col_type = "character"
            if non_empty:
                all_num = True
                for val in non_empty:
                    try:
                        float(val)
                    except ValueError:
                        all_num = False
                        break
                if all_num:
                    col_type = "numeric"
            variables.append({"name": name, "type": col_type})

        return {
            "ok": True,
            "path": to_r_posix_path(resolved),
            "format": "tsv" if delimiter == "\t" else "csv",
            "n_obs": n_obs,
            "n_vars": len(header),
            "truncated": len(header) > cap,
            "variables": variables,
        }

    def _inspect_dta(self, resolved: Path, *, cap: int, include_value_labels: bool) -> dict[str, Any]:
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
            out: dict[str, Any] = {
                "ok": True,
                "path": to_r_posix_path(resolved),
                "format": "dta",
                "data_label": str(pr_meta.file_label or ""),
                "n_obs": int(pr_meta.number_rows),
                "n_vars": len(col_names),
                "truncated": len(col_names) > cap,
                "variables": variables,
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
                    "message": f"Failed to read .dta metadata: {exc}",
                    "suggestions": [],
                },
            }

    def _inspect_r_binary(self, resolved: Path, *, fmt: str, cap: int) -> dict[str, Any]:
        probe = self._probe_fn(self.custom_r_path)
        if not probe.get("available") or not probe.get("rscriptPath"):
            return {
                "ok": False,
                "error": {
                    "kind": "r_not_found",
                    "rc": R_NOT_FOUND_RC,
                    "rc_label": "r_not_found",
                    "message": str(probe.get("reason") or "Local Rscript is required to inspect .rds/.RData files."),
                    "suggestions": [{"action": "Install R or configure Rscript path in Settings -> MCP."}],
                },
            }

        r_path_lit = _r_string_literal(to_r_posix_path(resolved))
        if fmt == "rds":
            expr = (
                f"obj <- readRDS({r_path_lit}); "
                f"if (is.data.frame(obj)) {{ "
                f"  nms <- names(obj); cap <- min(length(nms), {cap}); "
                f"  cls <- vapply(obj[seq_len(cap)], function(x) paste(class(x), collapse='/'), character(1)); "
                f"  cat(sprintf('DATAFRAME\\t%d\\t%d\\n', nrow(obj), ncol(obj))); "
                f"  for (i in seq_len(cap)) cat(sprintf('VAR\\t%s\\t%s\\n', nms[i], cls[i])) "
                f"}} else {{ "
                f"  cat(sprintf('OBJECT\\t%s\\t%d\\n', paste(class(obj), collapse='/'), length(obj))) "
                f"}}"
            )
        else:
            expr = (
                f"env <- new.env(parent = emptyenv()); nms <- load({r_path_lit}, envir = env); "
                f"for (nm in nms) {{ "
                f"  obj <- get(nm, envir = env); "
                f"  if (is.data.frame(obj)) {{ "
                f"    cat(sprintf('OBJ\\t%s\\tdata.frame\\t%d\\t%d\\n', nm, nrow(obj), ncol(obj))) "
                f"  }} else {{ "
                f"    cat(sprintf('OBJ\\t%s\\t%s\\t%d\\t0\\n', nm, paste(class(obj), collapse='/'), length(obj))) "
                f"  }} "
                f"}}"
            )

        try:
            proc = subprocess.run(
                [str(probe["rscriptPath"]), "--vanilla", "-e", expr],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
        except (subprocess.TimeoutExpired, OSError) as exc:
            return {
                "ok": False,
                "error": {
                    "kind": "r_inspect_failed",
                    "rc": -1,
                    "rc_label": "r_inspect_failed",
                    "message": f"Failed to inspect R binary file: {exc}",
                    "suggestions": [],
                },
            }

        if proc.returncode != 0:
            return {
                "ok": False,
                "error": {
                    "kind": "file_corrupt",
                    "rc": proc.returncode,
                    "rc_label": "file_corrupt",
                    "message": (proc.stderr or proc.stdout or f"Rscript exited with {proc.returncode}").strip(),
                    "suggestions": [],
                },
            }

        lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
        if fmt == "rds":
            n_obs: int | None = None
            n_vars = 0
            variables: list[dict[str, Any]] = []
            obj_class = "unknown"
            for ln in lines:
                parts = ln.split("\t")
                if parts[0] == "DATAFRAME" and len(parts) >= 3:
                    obj_class = "data.frame"
                    n_obs = int(parts[1])
                    n_vars = int(parts[2])
                elif parts[0] == "VAR" and len(parts) >= 3:
                    variables.append({"name": parts[1], "type": parts[2]})
                elif parts[0] == "OBJECT" and len(parts) >= 3:
                    obj_class = parts[1]
                    n_obs = int(parts[2])
            return {
                "ok": True,
                "path": to_r_posix_path(resolved),
                "format": "rds",
                "object_class": obj_class,
                "n_obs": n_obs,
                "n_vars": n_vars,
                "truncated": n_vars > cap,
                "variables": variables,
            }

        objects: list[dict[str, Any]] = []
        for ln in lines:
            parts = ln.split("\t")
            if parts[0] == "OBJ" and len(parts) >= 5:
                objects.append(
                    {
                        "name": parts[1],
                        "class": parts[2],
                        "n_obs": int(parts[3]),
                        "n_vars": int(parts[4]),
                    }
                )
        return {
            "ok": True,
            "path": to_r_posix_path(resolved),
            "format": fmt,
            "objects": objects,
            "n_objects": len(objects),
        }

    # ── 工具 3: r_lint_script ─────────────────────────────────────────────

    def r_lint_script(
        self,
        *,
        code: str | None = None,
        r_file: str | None = None,
    ) -> dict[str, Any]:
        """纯静态检查 R 代码或 .R 文件（语法 + 命令安全策略 + 原始数据只读保护），带真实行号。"""
        if not code and not r_file:
            return {
                "ok": False,
                "error": {
                    "kind": "invalid_request",
                    "rc": INVALID_REQUEST_RC,
                    "rc_label": "invalid_request",
                    "message": "Provide either `code` or `r_file` to r_lint_script.",
                    "suggestions": [],
                },
            }

        source = code or ""
        resolved_r: Path | None = None
        if r_file:
            resolved_r, err = self._resolve_allowed_file(r_file)
            if err is not None:
                return {
                    "ok": False,
                    "error": {
                        "kind": "policy_blocked",
                        "rc": POLICY_RC,
                        "rc_label": "policy_blocked",
                        "message": err,
                        "suggestions": [
                            {"action": "Place the .R script inside workspace inputs, outputs, or sourceDir."}
                        ],
                    },
                }
            assert resolved_r is not None
            if not resolved_r.is_file():
                return {
                    "ok": False,
                    "error": {
                        "kind": "file_not_found",
                        "rc": 601,
                        "rc_label": "file_not_found",
                        "message": f".R file not found: {r_file}",
                        "suggestions": [],
                    },
                }
            source = resolved_r.read_text(encoding="utf-8", errors="replace")

        findings: list[dict[str, Any]] = _lint_r_syntax(source)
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

        findings.sort(key=lambda item: (int(item.get("line", 0)), str(item.get("rule", ""))))
        error_count = sum(1 for f in findings if f.get("severity") == "error")
        warning_count = sum(1 for f in findings if f.get("severity") == "warning")
        return {
            "ok": True,
            "clean": error_count == 0 and warning_count == 0,
            "path": to_r_posix_path(resolved_r) if resolved_r else None,
            "error_count": error_count,
            "warning_count": warning_count,
            "policy_violation_count": len(guard_hits),
            "findings": findings,
        }

    # ── 工具 4: r_get_artifact ────────────────────────────────────────────

    def r_get_artifact(
        self,
        ref: str,
        *,
        start_line: int = 1,
        max_lines: int = 100,
    ) -> dict[str, Any]:
        """分页拉取缓存的大日志（log://）或图表元信息（graph://）。"""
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
                "message": f"Unsupported artifact ref scheme: {ref!r} (expected log:// or graph://).",
                "suggestions": [],
            },
        }

    # ── 工具 5: r_packages ────────────────────────────────────────────────

    def r_packages(self, *, packages: list[str] | None = None) -> dict[str, Any]:
        """只读列出本机 R 已安装关键计量/数据包及版本。"""
        probe = self._probe_fn(self.custom_r_path)
        if not probe.get("available") or not probe.get("rscriptPath"):
            return {
                "ok": False,
                "error": {
                    "kind": "r_not_found",
                    "rc": R_NOT_FOUND_RC,
                    "rc_label": "r_not_found",
                    "message": str(probe.get("reason") or "No local R (Rscript) installation detected."),
                    "suggestions": [{"action": "Install R or configure Rscript path in Settings -> MCP."}],
                },
            }

        expr = (
            "ip <- installed.packages()[, c('Package', 'Version'), drop = FALSE]; "
            "for (i in seq_len(nrow(ip))) cat(sprintf('%s\\t%s\\n', ip[i, 1], ip[i, 2]))"
        )
        try:
            proc = subprocess.run(
                [str(probe["rscriptPath"]), "--vanilla", "-e", expr],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
        except (subprocess.TimeoutExpired, OSError) as exc:
            return {
                "ok": False,
                "error": {
                    "kind": "r_packages_failed",
                    "rc": -1,
                    "rc_label": "r_packages_failed",
                    "message": f"Failed to query installed R packages: {exc}",
                    "suggestions": [],
                },
            }

        if proc.returncode != 0:
            return {
                "ok": False,
                "error": {
                    "kind": "r_packages_failed",
                    "rc": proc.returncode,
                    "rc_label": "r_packages_failed",
                    "message": (proc.stderr or proc.stdout or f"Rscript exited with {proc.returncode}").strip(),
                    "suggestions": [],
                },
            }

        installed: dict[str, str] = {}
        for ln in proc.stdout.splitlines():
            if "\t" not in ln:
                continue
            pkg, ver = ln.split("\t", 1)
            pkg = pkg.strip()
            if pkg:
                installed[pkg] = ver.strip()

        if packages:
            checked = [
                {"name": p, "installed": p in installed, "version": installed.get(p)}
                for p in packages
                if isinstance(p, str) and p.strip()
            ]
            return {
                "ok": True,
                "rVersion": probe.get("version"),
                "totalInstalled": len(installed),
                "packages": checked,
            }

        key_installed = [
            {"name": p, "version": installed[p]}
            for p in KEY_ECONOMETRICS_PACKAGES
            if p in installed
        ]
        key_missing = [p for p in KEY_ECONOMETRICS_PACKAGES if p not in installed]
        return {
            "ok": True,
            "rVersion": probe.get("version"),
            "totalInstalled": len(installed),
            "keyPackages": key_installed,
            "missingKeyPackages": key_missing,
        }

    # ── 工具 6: r_run ─────────────────────────────────────────────────────

    def r_run(
        self,
        *,
        code: str | None = None,
        r_file: str | None = None,
        timeout_ms: int = 300_000,
        working_dir: str | None = None,
        include_full_log: bool = False,
    ) -> dict[str, Any]:
        """在无状态 `Rscript --vanilla` 中执行 R 代码或 .R 脚本，施加 4 道安全护栏并自动收集图表与模型摘要。"""
        t0 = time.monotonic()
        run_id = uuid.uuid4().hex[:12]

        if not code and not r_file:
            return _build_error_envelope(
                kind="invalid_request",
                rc=INVALID_REQUEST_RC,
                message="Either `code` or `r_file` must be provided to r_run.",
                run_id=run_id,
            )

        effective_workdir = working_dir or self._default_working_dir()
        if working_dir is not None:
            if _ILLEGAL_PATH_CHARS_RE.search(working_dir) or '"' in working_dir:
                return _build_error_envelope(
                    kind="invalid_request",
                    rc=INVALID_REQUEST_RC,
                    message="working_dir contains illegal control or quote characters.",
                    run_id=run_id,
                )
            allowed = self._allowed_workspace_dirs()
            if allowed and not any(_is_within_dir(working_dir, root) for root in allowed):
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=f"working_dir {working_dir!r} is outside allowed workspace directories.",
                    run_id=run_id,
                )
            # 禁止把工作目录设在只读目录内
            if any(_is_within_dir(working_dir, pdir) for pdir in self._protected_dirs()):
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=f"working_dir {working_dir!r} cannot be inside a read-only input/source directory.",
                    run_id=run_id,
                )

        # 校验 r_file 边界与内容安全
        resolved_r_file: Path | None = None
        if r_file is not None:
            if '"' in r_file or _ILLEGAL_PATH_CHARS_RE.search(r_file):
                return _build_error_envelope(
                    kind="invalid_request",
                    rc=INVALID_REQUEST_RC,
                    message="r_file path must not contain double-quote or control characters.",
                    run_id=run_id,
                )
            resolved_r_file, err = self._resolve_allowed_file(r_file, base_dir=effective_workdir)
            if err is not None:
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=err,
                    run_id=run_id,
                    suggestions=[
                        {"action": "Place .R scripts inside workspace inputs, outputs, or sourceDir."}
                    ],
                )
            assert resolved_r_file is not None
            if '"' in str(resolved_r_file):
                return _build_error_envelope(
                    kind="invalid_request",
                    rc=INVALID_REQUEST_RC,
                    message="Resolved r_file path must not contain double-quote characters.",
                    run_id=run_id,
                )
            if not resolved_r_file.is_file():
                return _build_error_envelope(
                    kind="file_not_found",
                    rc=601,
                    message=f".R file not found: {r_file}",
                    run_id=run_id,
                )
            file_code = resolved_r_file.read_text(encoding="utf-8", errors="replace")
            file_violations = self._scan_all_guards(
                file_code,
                working_dir=effective_workdir,
                visited_files={str(resolved_r_file)},
            )
            if file_violations:
                first = file_violations[0]
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=first["reason"],
                    run_id=run_id,
                    command=first.get("line_text"),
                    line=first.get("line"),
                    suggestions=[
                        {
                            "action": (
                                "Remove blocked OS/install/delete calls and write all outputs "
                                "under KAUSAL_WORKSPACE_OUTPUTS/r/ instead of inputs/source."
                            )
                        }
                    ],
                )

        if code:
            inline_violations = self._scan_all_guards(code, working_dir=effective_workdir)
            if inline_violations:
                first = inline_violations[0]
                return _build_error_envelope(
                    kind="policy_blocked",
                    rc=POLICY_RC,
                    message=first["reason"],
                    run_id=run_id,
                    command=first.get("line_text"),
                    line=first.get("line"),
                    suggestions=[
                        {"action": "Remove blocked calls or redirect file writes to outputs/r/."}
                    ],
                )

        # 探测本机 R 可用性
        probe = self._probe_fn(self.custom_r_path)
        if not probe.get("available") or not probe.get("rscriptPath"):
            return _build_error_envelope(
                kind="r_not_found",
                rc=R_NOT_FOUND_RC,
                message=str(
                    probe.get("reason")
                    or "No local R (Rscript) installation detected. Configure R path in Kausal MCP settings."
                ),
                run_id=run_id,
                elapsed_ms=int((time.monotonic() - t0) * 1000),
                suggestions=[
                    {
                        "action": (
                            "Install R (4.x) and ensure Rscript is available, or configure the custom "
                            "Rscript path in Settings -> MCP."
                        )
                    }
                ],
            )

        rscript_exe = str(probe["rscriptPath"])
        r_version = probe.get("version")

        outputs_root = Path(self.workspace_outputs or effective_workdir)
        graphs_dir = outputs_root / "r" / "graphs" / run_id
        timeout_s = max(1.0, min(float(timeout_ms) / 1000.0, 1800.0))

        with tempfile.TemporaryDirectory(prefix=f"kausal_r_{run_id}_") as tmp_dir_str:
            tmp_dir = Path(tmp_dir_str)
            user_script_path = tmp_dir / "user_script.R"
            summary_out_path = tmp_dir / "summary.json"
            wrapper_path = tmp_dir / "wrapper.R"

            if resolved_r_file is not None and not code:
                target_user_script = resolved_r_file
            elif resolved_r_file is not None and code:
                combined_src = (
                    f'source({_r_string_literal(to_r_posix_path(resolved_r_file))}, local = .GlobalEnv)\n'
                    f"{code}\n"
                )
                user_script_path.write_text(combined_src, encoding="utf-8")
                target_user_script = user_script_path
            else:
                user_script_path.write_text((code or "") + "\n", encoding="utf-8")
                target_user_script = user_script_path

            wrapper_code = _build_r_wrapper_code(
                workdir=effective_workdir,
                user_script=str(target_user_script),
                graphs_dir=str(graphs_dir),
                summary_out=str(summary_out_path),
            )
            wrapper_path.write_text(wrapper_code, encoding="utf-8")

            run_env = os.environ.copy()
            run_env["KAUSAL_R_RUN_ID"] = run_id
            run_env["KAUSAL_R_USER_SCRIPT"] = to_r_posix_path(target_user_script)
            run_env["KAUSAL_R_GRAPHS_DIR"] = to_r_posix_path(graphs_dir)
            run_env["KAUSAL_R_SUMMARY_OUT"] = to_r_posix_path(summary_out_path)

            try:
                proc = subprocess.run(
                    [rscript_exe, "--vanilla", str(wrapper_path)],
                    cwd=effective_workdir if Path(effective_workdir).is_dir() else None,
                    env=run_env,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    text=True,
                    timeout=timeout_s,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                self._cleanup_empty_graph_dir(graphs_dir)
                return _build_error_envelope(
                    kind="timeout",
                    rc=TIMEOUT_RC,
                    message=f"R execution timed out after {int(timeout_s)}s.",
                    run_id=run_id,
                    elapsed_ms=int((time.monotonic() - t0) * 1000),
                    r_version=r_version,
                    suggestions=[
                        {"action": "Increase timeout_ms or simplify the R computation."}
                    ],
                )
            except OSError as exc:
                self._cleanup_empty_graph_dir(graphs_dir)
                return _build_error_envelope(
                    kind="adapter_crash",
                    rc=-1,
                    message=f"Failed to launch Rscript: {exc}",
                    run_id=run_id,
                    elapsed_ms=int((time.monotonic() - t0) * 1000),
                    r_version=r_version,
                )

            elapsed_ms = int((time.monotonic() - t0) * 1000)

            # 合并 stdout/stderr 并分页缓存
            stdout_text = proc.stdout or ""
            stderr_text = proc.stderr or ""
            combined_log = stdout_text
            if stderr_text:
                combined_log = f"{stdout_text}\n[stderr]\n{stderr_text}" if stdout_text else stderr_text

            log_summary = _summarize_log(
                combined_log,
                run_id=run_id,
                include_full_log=include_full_log,
                artifacts=self._artifacts,
            )

            # 收集生成的图表
            exported_graphs = self._collect_graphs(graphs_dir, outputs_root=outputs_root, run_id=run_id)

            # 读取模型摘要 JSON
            models: list[dict[str, Any]] = []
            if summary_out_path.is_file():
                try:
                    parsed = json.loads(summary_out_path.read_text(encoding="utf-8", errors="replace"))
                    if isinstance(parsed, dict) and isinstance(parsed.get("models"), list):
                        models = [m for m in parsed["models"] if isinstance(m, dict)]
                except Exception:
                    models = []

            ok = proc.returncode == 0
            error_obj: dict[str, Any] | None = None
            if not ok:
                err_msg = stderr_text.strip() or stdout_text.strip() or f"Rscript exited with code {proc.returncode}"
                error_obj = {
                    "kind": "r_runtime_error",
                    "rc": int(proc.returncode),
                    "rc_label": "r_runtime_error",
                    "message": err_msg[:1000],
                    "command": None,
                    "line": None,
                    "suggestions": [],
                }

            return {
                "ok": ok,
                "rc": int(proc.returncode),
                "run_id": run_id,
                "elapsed_ms": elapsed_ms,
                "r": {"version": r_version},
                "models": models,
                "log": log_summary,
                "graphs": exported_graphs,
                "warnings": [],
                "error": error_obj,
            }

    def _cleanup_empty_graph_dir(self, graphs_dir: Path) -> None:
        try:
            if graphs_dir.is_dir() and not any(graphs_dir.iterdir()):
                graphs_dir.rmdir()
        except OSError:
            pass

    def _collect_graphs(
        self,
        graphs_dir: Path,
        *,
        outputs_root: Path,
        run_id: str,
    ) -> list[dict[str, Any]]:
        if not graphs_dir.is_dir():
            return []
        files = sorted(
            (p for p in graphs_dir.iterdir() if p.is_file() and p.suffix.lower() in {".png", ".svg", ".pdf"}),
            key=lambda p: p.name,
        )
        exported: list[dict[str, Any]] = []
        for idx, file_path in enumerate(files, start=1):
            try:
                size = file_path.stat().st_size
            except OSError:
                continue
            if size <= 0:
                try:
                    file_path.unlink()
                except OSError:
                    pass
                continue
            ext = file_path.suffix.lower().lstrip(".")
            ref = f"graph://{run_id}/{idx}"
            try:
                rel_path = to_r_posix_path(file_path.relative_to(outputs_root))
            except ValueError:
                rel_path = to_r_posix_path(file_path)

            entry = {
                "ref": ref,
                "name": file_path.stem,
                "format": ext,
                "path": rel_path,
                "bytes": size,
            }
            self._artifacts.put(
                ref,
                {
                    "name": file_path.stem,
                    "format": ext,
                    "mimeType": f"image/{'svg+xml' if ext == 'svg' else ext}",
                    "path": rel_path,
                    "bytes": size,
                },
            )
            exported.append(entry)

        if not exported:
            self._cleanup_empty_graph_dir(graphs_dir)
        return exported


# ─────────────────────────────────────────────────────────────────────────────
# CLI 入口（python -m killstata_econometrics_engine.r_bridge --probe）
# ─────────────────────────────────────────────────────────────────────────────


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="killstata_econometrics_engine.r_bridge",
        description="Kausal built-in R (Rscript) probe & bridge CLI",
    )
    parser.add_argument(
        "--probe",
        action="store_true",
        help="Run fast read-only local Rscript probe and emit single-line JSON.",
    )
    parser.add_argument(
        "--r-path",
        dest="r_path",
        default=None,
        help="Optional custom R installation directory or Rscript executable path.",
    )
    args = parser.parse_args(argv)

    if args.probe:
        result = probe_r_installation(args.r_path)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0

    parser.print_help(sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
