"""探索期只读快照快执行器：仅用于探索预检，绝不用于 research_deliver 正式冷重放。

注意：进程内 audit hook 仅作为探索期 fork 子进程的只读防误写护栏，不构成 OS 级强隔离沙箱。
"""
from __future__ import annotations

from contextlib import suppress
import io
import json
import math
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import time
import traceback
from typing import Any

from .errors import EngineError
from .parallel_fork import _should_use_fork

MAX_OUTPUT_BYTES = 64 * 1024
MAX_CODE_BYTES = 512 * 1024
MAX_TIMEOUT_S = 60.0
DEFAULT_TIMEOUT_S = 10.0

_WRITE_OPEN_FLAGS = (
    os.O_WRONLY
    | os.O_RDWR
    | os.O_CREAT
    | os.O_TRUNC
    | os.O_APPEND
)
_SINGLE_PATH_DIR_FD_INDEX: dict[str, int | None] = {
    "os.remove": 1,
    "os.rmdir": 1,
    "os.mkdir": 2,
    "os.truncate": None,
    "os.chmod": 2,
    "os.chown": 3,
    "os.utime": 3,
    "shutil.rmtree": 1,
}
_DUAL_PATH_WRITE_EVENTS = frozenset({"os.rename", "os.link"})
_GUARDED_EVENTS = frozenset({"open", "os.symlink"}) | frozenset(_SINGLE_PATH_DIR_FD_INDEX) | _DUAL_PATH_WRITE_EVENTS


class _BoundedTextWriter(io.TextIOBase):
    """按 UTF-8 字节上限截断捕获文本输出，避免探索脚本海量打印撑爆内存。"""

    def __init__(self, limit: int = MAX_OUTPUT_BYTES) -> None:
        self._limit = limit
        self._buf = bytearray()
        self.truncated = False

    def writable(self) -> bool:
        return True

    def write(self, s: str) -> int:
        if not isinstance(s, str):
            s = str(s)
        raw = s.encode("utf-8", errors="replace")
        remaining = self._limit - len(self._buf)
        if remaining > 0:
            self._buf.extend(raw[:remaining])
        if len(raw) > remaining:
            self.truncated = True
        return len(s)

    def flush(self) -> None:
        return None

    def getvalue(self) -> str:
        return self._buf.decode("utf-8", errors="replace")


def _validate_clean_path_str(raw: Any, field: str) -> Path:
    if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
        raise EngineError("INVALID_ARGUMENT", f"{field} 必须是非空有效路径字符串。", field=field)
    p = Path(raw)
    if ".." in p.parts:
        raise EngineError("INVALID_ARGUMENT", f"{field} 不允许包含路径穿越片段 '..'。", field=field)
    return p


def _resolve_inputs_guards(cwd_real: Path, raw_inputs: Any, shadow_real: Path | None) -> tuple[str, ...]:
    roots: list[str] = []
    candidates: list[Path] = []
    if raw_inputs is not None and raw_inputs != "":
        candidates.append(_validate_clean_path_str(raw_inputs, "inputs_dir"))
    for implicit in (cwd_real / "inputs", cwd_real.parent / "inputs"):
        if implicit.is_dir():
            candidates.append(implicit)
    if shadow_real is not None:
        candidates.append(shadow_real)
    for cand in candidates:
        resolved = os.path.realpath(str(cand))
        if resolved and resolved not in roots:
            roots.append(resolved)
    return tuple(roots)


def _install_readonly_audit_hook(protected_roots: tuple[str, ...]) -> None:
    if not protected_roots:
        return
    in_hook = False

    def _is_protected(path_obj: Any) -> bool:
        if path_obj is None or isinstance(path_obj, int):
            return False
        raw = os.fsdecode(path_obj)
        if not raw:
            return False
        abs_path = os.path.abspath(raw)
        real_target = os.path.realpath(abs_path)
        real_parent = os.path.realpath(os.path.dirname(abs_path))
        for root in protected_roots:
            prefix = root if root.endswith(os.sep) else root + os.sep
            if real_target == root or real_target.startswith(prefix):
                return True
            if real_parent == root or real_parent.startswith(prefix):
                return True
        return False

    def _reject_if_protected(path_obj: Any) -> None:
        if _is_protected(path_obj):
            raise PermissionError("探索执行器禁止写入只读 inputs/ 或影子缓存目录。")

    def _hook(event: str, args: tuple[Any, ...]) -> None:
        nonlocal in_hook
        if in_hook or event not in _GUARDED_EVENTS:
            return
        in_hook = True
        try:
            if event == "open":
                file_obj, mode, flags = args[0], args[1], args[2]
                wants_write = (isinstance(mode, str) and any(ch in mode for ch in "wax+")) or (
                    isinstance(flags, int) and (flags & _WRITE_OPEN_FLAGS) != 0
                )
                if wants_write:
                    _reject_if_protected(file_obj)
            elif event in _SINGLE_PATH_DIR_FD_INDEX:
                fd_idx = _SINGLE_PATH_DIR_FD_INDEX[event]
                if fd_idx is not None and len(args) > fd_idx and args[fd_idx] is not None:
                    raise PermissionError("探索执行器禁止通过 dir_fd 修改文件系统。")
                _reject_if_protected(args[0])
            elif event in _DUAL_PATH_WRITE_EVENTS:
                if len(args) >= 4 and (args[2] is not None or args[3] is not None):
                    raise PermissionError("探索执行器禁止通过 dir_fd 重命名或链接文件。")
                _reject_if_protected(args[0])
                _reject_if_protected(args[1])
            elif event == "os.symlink":
                if len(args) >= 3 and args[2] is not None:
                    raise PermissionError("探索执行器禁止通过 dir_fd 创建符号链接。")
                _reject_if_protected(args[1])
        finally:
            in_hook = False

    sys.addaudithook(_hook)


def _exec_in_current_process(
    code: str,
    filename: str,
    cwd_real: Path,
    protected_roots: tuple[str, ...],
    shadow_real: Path | None,
    *,
    forked: bool,
) -> dict[str, Any]:
    t0 = time.monotonic()
    os.chdir(cwd_real)
    # 注：fork 子进程沿用 Zygote 进程启动时的哈希种子；此处同步环境变量供子任务一致读取。
    os.environ["PYTHONHASHSEED"] = "0"
    os.environ["KAUSAL_EXPLORE"] = "1"
    if shadow_real is not None:
        os.environ["KAUSAL_PARQUET_SHADOW_DIR"] = str(shadow_real)

    out_writer = _BoundedTextWriter(MAX_OUTPUT_BYTES)
    err_writer = _BoundedTextWriter(MAX_OUTPUT_BYTES)
    sys.stdout = out_writer
    sys.stderr = err_writer

    ok = True
    exit_code = 0
    error_obj: dict[str, str] | None = None
    try:
        compiled = compile(code, filename, "exec")
        _install_readonly_audit_hook(protected_roots)
        ns: dict[str, Any] = {"__name__": "__main__", "__file__": filename}
        exec(compiled, ns, ns)
    except SystemExit as exc:
        raw_code = exc.code
        if raw_code is None or raw_code == 0:
            ok = True
            exit_code = 0
        elif isinstance(raw_code, int) and not isinstance(raw_code, bool):
            ok = False
            exit_code = raw_code
            error_obj = {"code": "SYSTEM_EXIT", "message": f"脚本退出码为 {raw_code}"}
        else:
            ok = False
            exit_code = 1
            err_writer.write(f"{raw_code}\n")
            error_obj = {"code": "SYSTEM_EXIT", "message": str(raw_code)[:300]}
    except BaseException as exc:
        ok = False
        exit_code = 1
        err_writer.write(traceback.format_exc())
        error_obj = {"code": type(exc).__name__, "message": str(exc)[:300]}

    res: dict[str, Any] = {
        "ok": ok,
        "exitCode": exit_code,
        "timedOut": False,
        "stdout": out_writer.getvalue(),
        "stderr": err_writer.getvalue(),
        "stdoutTruncated": out_writer.truncated,
        "stderrTruncated": err_writer.truncated,
        "elapsedMs": max(0, int((time.monotonic() - t0) * 1000)),
        "forked": forked,
        "exploreOnly": True,
    }
    if error_obj is not None:
        res["error"] = error_obj
    return res


def _run_forked(
    code: str,
    filename: str,
    cwd_real: Path,
    protected_roots: tuple[str, ...],
    shadow_real: Path | None,
    timeout_s: float,
) -> dict[str, Any]:
    t0 = time.monotonic()
    r_fd, w_fd = os.pipe()
    with suppress(OSError, ValueError):
        sys.stdout.flush()
    with suppress(OSError, ValueError):
        sys.stderr.flush()
    try:
        pid = os.fork()
    except OSError:
        os.close(r_fd)
        os.close(w_fd)
        raise

    if pid == 0:
        with suppress(OSError):
            os.setpgrp()
        if hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
        os.close(r_fd)
        try:
            result = _exec_in_current_process(code, filename, cwd_real, protected_roots, shadow_real, forked=True)
            payload = json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except Exception as exc:
            fallback = {
                "ok": False,
                "exitCode": 1,
                "timedOut": False,
                "stdout": "",
                "stderr": "",
                "stdoutTruncated": False,
                "stderrTruncated": False,
                "elapsedMs": 0,
                "forked": True,
                "exploreOnly": True,
                "error": {"code": type(exc).__name__, "message": str(exc)[:300]},
            }
            payload = json.dumps(fallback, ensure_ascii=False).encode("utf-8")
        try:
            view = memoryview(payload)
            written = 0
            while written < len(view):
                try:
                    n = os.write(w_fd, view[written:])
                except InterruptedError:
                    continue
                if n <= 0:
                    break
                written += n
        finally:
            with suppress(OSError):
                os.close(w_fd)
            os._exit(0)

    os.close(w_fd)
    if hasattr(os, "set_blocking"):
        os.set_blocking(r_fd, False)
    deadline = t0 + timeout_s
    chunks: list[bytes] = []
    timed_out = False
    selector = selectors.DefaultSelector()
    try:
        selector.register(r_fd, selectors.EVENT_READ)
        eof = False
        while not eof:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            try:
                events = selector.select(timeout=remaining)
            except InterruptedError:
                continue
            if not events:
                timed_out = True
                break
            while True:
                try:
                    chunk = os.read(r_fd, 65536)
                except BlockingIOError:
                    break
                except InterruptedError:
                    continue
                if not chunk:
                    eof = True
                    break
                chunks.append(chunk)
    finally:
        with suppress(Exception):
            selector.close()
        with suppress(OSError):
            os.close(r_fd)
        if timed_out:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                with suppress(OSError):
                    os.kill(pid, signal.SIGKILL)
        while True:
            try:
                os.waitpid(pid, 0)
                break
            except InterruptedError:
                continue
            except ChildProcessError:
                break

    if timed_out:
        return {
            "ok": False,
            "exitCode": -9,
            "timedOut": True,
            "stdout": "",
            "stderr": "",
            "stdoutTruncated": False,
            "stderrTruncated": False,
            "elapsedMs": max(0, int((time.monotonic() - t0) * 1000)),
            "forked": True,
            "exploreOnly": True,
            "error": {"code": "TIMEOUT", "message": f"探索脚本执行超时（>{timeout_s:.1f}s）。"},
        }

    raw = b"".join(chunks)
    if not raw:
        return {
            "ok": False,
            "exitCode": -1,
            "timedOut": False,
            "stdout": "",
            "stderr": "",
            "stdoutTruncated": False,
            "stderrTruncated": False,
            "elapsedMs": max(0, int((time.monotonic() - t0) * 1000)),
            "forked": True,
            "exploreOnly": True,
            "error": {"code": "WORKER_CRASHED", "message": "探索子进程异常退出，未返回输出。"},
        }
    return json.loads(raw.decode("utf-8"))


def _run_subprocess_fallback(
    code: str,
    filename: str,
    cwd_real: Path,
    protected_roots: tuple[str, ...],
    shadow_real: Path | None,
    timeout_s: float,
) -> dict[str, Any]:
    t0 = time.monotonic()
    payload = json.dumps(
        {
            "code": code,
            "filename": filename,
            "cwd": str(cwd_real),
            "protectedRoots": list(protected_roots),
            "shadowDir": str(shadow_real) if shadow_real is not None else None,
        },
        ensure_ascii=False,
    )
    driver = (
        "import json, sys; from pathlib import Path; "
        "from killstata_econometrics_engine.explore_runner import _exec_in_current_process; "
        "p = json.loads(sys.stdin.buffer.read().decode('utf-8')); "
        "out = _exec_in_current_process(p['code'], p['filename'], Path(p['cwd']), "
        "tuple(p['protectedRoots']), Path(p['shadowDir']) if p['shadowDir'] else None, forked=False); "
        "sys.__stdout__.buffer.write(json.dumps(out, ensure_ascii=False).encode('utf-8')); sys.__stdout__.buffer.flush()"
    )
    env = dict(os.environ)
    env["PYTHONHASHSEED"] = "0"
    env["PYTHONUTF8"] = "1"
    env["KAUSAL_EXPLORE"] = "1"
    if shadow_real is not None:
        env["KAUSAL_PARQUET_SHADOW_DIR"] = str(shadow_real)
    src_root = str(Path(__file__).resolve().parent.parent)
    prev_py = env.get("PYTHONPATH", "")
    if src_root not in prev_py.split(os.pathsep):
        env["PYTHONPATH"] = f"{src_root}{os.pathsep}{prev_py}" if prev_py else src_root
    try:
        proc = subprocess.run(
            [sys.executable, "-P", "-c", driver],
            input=payload,
            cwd=str(cwd_real),
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_s,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "exitCode": -9,
            "timedOut": True,
            "stdout": "",
            "stderr": "",
            "stdoutTruncated": False,
            "stderrTruncated": False,
            "elapsedMs": max(0, int((time.monotonic() - t0) * 1000)),
            "forked": False,
            "exploreOnly": True,
            "error": {"code": "TIMEOUT", "message": f"探索脚本执行超时（>{timeout_s:.1f}s）。"},
        }
    if proc.returncode != 0 or not proc.stdout.strip():
        return {
            "ok": False,
            "exitCode": proc.returncode or 1,
            "timedOut": False,
            "stdout": "",
            "stderr": (proc.stderr or "")[:4096],
            "stdoutTruncated": False,
            "stderrTruncated": len(proc.stderr or "") > 4096,
            "elapsedMs": max(0, int((time.monotonic() - t0) * 1000)),
            "forked": False,
            "exploreOnly": True,
            "error": {"code": "EXPLORE_SUBPROCESS_FAILED", "message": (proc.stderr or "探索子进程执行失败")[:300]},
        }
    return json.loads(proc.stdout)


def run_explore_script(params: dict[str, Any]) -> dict[str, Any]:
    """在一次性隔离 fork 子进程（非 POSIX/禁 fork 时独立子进程）中快速执行探索 Python 脚本。

    仅用于探索预检，绝不用于 research_deliver 正式冷重放。
    """
    if not isinstance(params, dict):
        raise EngineError("INVALID_ARGUMENT", "explore_exec 参数必须是 JSON 对象。")

    raw_cwd = params.get("cwd")
    cwd_path = Path(os.getcwd()) if raw_cwd is None else _validate_clean_path_str(raw_cwd, "cwd")
    cwd_real = Path(os.path.realpath(str(cwd_path)))
    if not cwd_real.is_dir():
        raise EngineError("INVALID_ARGUMENT", f"cwd 目录不存在：{raw_cwd}", field="cwd")

    raw_root = params.get("workspace_root", params.get("workspaceRoot"))
    root_real: Path | None = None
    if raw_root is not None and raw_root != "":
        root_real = Path(os.path.realpath(str(_validate_clean_path_str(raw_root, "workspace_root"))))
        try:
            cwd_real.relative_to(root_real)
        except ValueError as exc:
            raise EngineError("INVALID_ARGUMENT", "cwd 超出允许的工作区根目录。", field="cwd") from exc

    raw_shadow = params.get("parquet_shadow_dir", params.get("parquetShadowDir"))
    shadow_real: Path | None = None
    if raw_shadow is not None and raw_shadow != "":
        shadow_real = Path(os.path.realpath(str(_validate_clean_path_str(raw_shadow, "parquet_shadow_dir"))))

    raw_code = params.get("code")
    raw_script = params.get("script_path", params.get("scriptPath"))
    if raw_code is not None:
        if not isinstance(raw_code, str) or "\x00" in raw_code or not raw_code.strip():
            raise EngineError("INVALID_ARGUMENT", "code 必须是非空有效字符串。", field="code")
        if len(raw_code.encode("utf-8")) > MAX_CODE_BYTES:
            raise EngineError("INVALID_ARGUMENT", f"code 体积超过上限（{MAX_CODE_BYTES} 字节）。", field="code")
        code = raw_code
        filename = "<explore>"
    elif raw_script is not None:
        sp = _validate_clean_path_str(raw_script, "script_path")
        cand = sp if sp.is_absolute() else (cwd_real / sp)
        if cand.is_symlink():
            raise EngineError("INVALID_ARGUMENT", "script_path 不允许为符号链接。", field="script_path")
        sp_real = Path(os.path.realpath(str(cand)))
        boundary = root_real or cwd_real
        try:
            sp_real.relative_to(boundary)
        except ValueError as exc:
            raise EngineError("INVALID_ARGUMENT", "script_path 超出允许的目录范围。", field="script_path") from exc
        if not sp_real.is_file():
            raise EngineError("INPUT_NOT_FOUND", f"找不到探索脚本：{raw_script}", field="script_path")
        if sp_real.stat().st_size > MAX_CODE_BYTES:
            raise EngineError("INVALID_ARGUMENT", f"探索脚本体积超过上限（{MAX_CODE_BYTES} 字节）。", field="script_path")
        code = sp_real.read_text(encoding="utf-8")
        filename = str(sp_real)
    else:
        raise EngineError("INVALID_ARGUMENT", "explore_exec 需要提供 code 或 script_path。", field="code")

    raw_timeout = params.get("timeout_s", params.get("timeoutS", DEFAULT_TIMEOUT_S))
    if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, float)):
        raise EngineError("INVALID_ARGUMENT", "timeout_s 必须是正有限数。", field="timeout_s")
    timeout_s = float(raw_timeout)
    if not math.isfinite(timeout_s) or timeout_s <= 0.0:
        raise EngineError("INVALID_ARGUMENT", "timeout_s 必须是正有限数。", field="timeout_s")
    timeout_s = min(timeout_s, MAX_TIMEOUT_S)

    raw_inputs = params.get("inputs_dir", params.get("inputsDir"))
    protected_roots = _resolve_inputs_guards(cwd_real, raw_inputs, shadow_real)

    worker_mod = sys.modules.get("killstata_econometrics_engine.readonly_worker")
    in_worker = bool(getattr(worker_mod, "_IN_WORKER_LOOP", False)) if worker_mod is not None else False
    use_fork = (not in_worker) and _should_use_fork(2, 2)
    if use_fork:
        return _run_forked(code, filename, cwd_real, protected_roots, shadow_real, timeout_s)
    return _run_subprocess_fallback(code, filename, cwd_real, protected_roots, shadow_real, timeout_s)
