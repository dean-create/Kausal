"""预热只读 Python Worker（NDJSON stdio）：POSIX 下每次请求 os.fork() 共享 CoW 内存且零状态污染，Windows 降级进程内执行。"""
from __future__ import annotations

from contextlib import suppress
import importlib
import io
import json
import os
from pathlib import Path
import signal
import sys
from typing import Any

from .errors import EngineError
from .parallel_fork import _should_use_fork

_ACTIVE_CHILD_PID: int | None = None
_IN_WORKER_LOOP = False
_ECON_PREWARMED = False
_ECON_PREWARM_OPS = frozenset({"script_preflight", "assess_l2", "assess_l3", "spec_curve", "explore_exec"})
_LAZY_OP_TARGETS: dict[str, tuple[str, str]] = {
    "assess_l2": ("credibility_checks", "assess_l2"),
    "assess_l3": ("credibility_l3", "assess_l3"),
    "explore_exec": ("explore_runner", "run_explore_script"),
    "plot_export_pdf": ("plot_export", "export_plot_pdf"),
    "live_manuscript_export": ("live_manuscript", "export_live_manuscript"),
    "live_manuscript_refresh": ("live_manuscript", "refresh_live_manuscript"),
    "live_manuscript_slots": ("live_manuscript", "list_manuscript_slots"),
    "table1_export": ("table1", "_cli_export_table1"),
    "sample_flow_appendix_export": ("sample_flow_appendix", "export_appendix_a1"),
    "stata_migrate_analyze": ("stata_migrate", "analyze_stata_project"),
    "stata_migrate_compare": ("stata_migrate", "compare_stata_python"),
    "pdf_replication_extract": ("pdf_replication", "extract_pdf_tables"),
    "pdf_replication_compare": ("pdf_replication", "compare_replication_table"),
}


def _handle_sigterm(_signum: int, _frame: Any) -> None:
    child_pid = _ACTIVE_CHILD_PID
    if child_pid is not None:
        if hasattr(os, "killpg"):
            try:
                os.killpg(child_pid, signal.SIGTERM)
            except OSError:
                pass
        try:
            os.kill(child_pid, signal.SIGTERM)
        except OSError:
            pass
    raise SystemExit(128 + signal.SIGTERM)


def _prewarm_econ() -> None:
    """在 fork() 之前按需加载重型计量库，使后续子进程共享只读内存页（不改动 __init__.py 惰性导入）。"""
    global _ECON_PREWARMED
    if _ECON_PREWARMED:
        return
    _ECON_PREWARMED = True
    for mod in ("statsmodels.api", "statspai"):
        with suppress(Exception):
            __import__(mod)


def _prewarm() -> None:
    """在主进程预加载常用科学计算与引擎模块，供 POSIX fork 子进程通过 CoW 共享。"""
    for mod in ("numpy", "pandas", "scipy", "pyarrow", "duckdb"):
        try:
            __import__(mod)
        except Exception:
            pass
    from . import credibility_checks, data_profile, inspect_tool, report_export, structured_preview, tables  # noqa: F401

    if os.environ.get("KAUSAL_ZYGOTE_PREWARM_ECON") == "1":
        _prewarm_econ()


def _dispatch(op: str, args: dict[str, Any]) -> Any:
    if op == "ping":
        return {"pong": True}

    if op == "tables_preview":
        from .tables import preview_table

        use_labels = args.get("use_value_labels")
        if use_labels is None and "labels" in args:
            use_labels = args["labels"] == "labels"
        raw_col_offset = args.get("col_offset", args.get("colOffset", 0))
        raw_col_limit = args.get("col_limit", args.get("colLimit"))
        col_offset_val = raw_col_offset if isinstance(raw_col_offset, bool) else int(raw_col_offset or 0)
        col_limit_val = (
            None
            if raw_col_limit is None
            else (raw_col_limit if isinstance(raw_col_limit, bool) else int(raw_col_limit))
        )
        return preview_table(
            args["file"],
            encoding=args.get("encoding"),
            use_value_labels=use_labels,
            sheet=args.get("sheet"),
            offset=int(args.get("offset", 0)),
            limit=int(args.get("limit", 50)),
            col_offset=col_offset_val,
            col_limit=col_limit_val,
        )

    if op == "tables_profile":
        from .tables import profile_workbook

        return profile_workbook(args["file"])

    if op == "structured_preview":
        from .structured_preview import MAX_EXCEL_ROWS, preview_structured_file

        max_rows = args.get("max_rows", args.get("maxRows", MAX_EXCEL_ROWS))
        return preview_structured_file(
            args["file"],
            sheet=args.get("sheet"),
            max_rows=int(max_rows),
        )

    if op == "data_profile":
        from .data_profile import profile_table

        source = args.get("source") if "source" in args else args["file"]
        read_options = args.get("read_options", args.get("readOptions"))
        max_rows = int(args.get("max_rows", args.get("maxRows", 20000)))
        return profile_table(
            source,
            read_options=read_options,
            max_rows=max_rows,
            key_candidates=args.get("key_candidates", args.get("keyCandidates")),
            time_columns=args.get("time_columns", args.get("timeColumns")),
            cache=bool(args.get("cache", True)),
        )

    if op == "inspect_tool":
        from .inspect_tool import main as inspect_main

        argv = args.get("argv")
        if not isinstance(argv, list) or not all(isinstance(x, str) for x in argv):
            raise EngineError("INVALID_ARGUMENT", "inspect_tool 需要字符串数组 argv。")
        buf = io.StringIO()
        old_stdout = sys.stdout
        sys.stdout = buf
        try:
            rc = inspect_main(argv)
        finally:
            sys.stdout = old_stdout
        raw_out = buf.getvalue().strip()
        if not raw_out:
            raise EngineError("INSPECT_FAILED", f"inspect_tool 无输出 (exit={rc})。")
        parsed = json.loads(raw_out)
        if rc != 0:
            code = str(parsed.get("error") or "INSPECT_FAILED")
            msg = str(parsed.get("message") or raw_out[:300])
            raise EngineError(code, msg)
        return parsed

    if op == "audit_and_scan":
        from .credibility_checks import audit_and_scan

        if "files" in args and isinstance(args["files"], list):
            files = [Path(p) for p in args["files"]]
        else:
            files = [Path(args["entrypoint"]), *[Path(s) for s in (args.get("support") or [])]]
        return audit_and_scan(files)

    if op == "report_export":
        from .report_export import run_report_export

        return run_report_export(args["manifest"], args["output"])

    if op == "script_preflight":
        from .script_preflight import preflight_script

        return preflight_script(
            args.get("script_path") or args.get("scriptPath") or args["script"],
            args.get("workdir") or args.get("outputs_dir") or args.get("outputsDir") or os.getcwd(),
            args.get("inputs_dir") or args.get("inputsDir") or "",
            sample_rows=int(args.get("sample_rows", args.get("sampleRows", 200))),
            timeout_s=float(args.get("timeout_s", args.get("timeoutS", 10.0))),
            pydeps_dir=args.get("pydeps_dir", args.get("pydepsDir")),
        )

    if op == "spec_curve":
        from .spec_curve import run_spec_curve_from_dict

        return run_spec_curve_from_dict(args)

    target = _LAZY_OP_TARGETS.get(op)
    if target is not None:
        mod_name, fn_name = target
        try:
            mod = importlib.import_module(f".{mod_name}", __package__)
        except ModuleNotFoundError as err:
            if err.name in {mod_name, f"{__package__}.{mod_name}"}:
                raise EngineError("OP_UNAVAILABLE", f"操作 {op} 对应模块尚未就绪：{mod_name}") from err
            raise
        return getattr(mod, fn_name)(args)

    raise EngineError("INVALID_ARGUMENT", f"不支持的 worker 操作：{op}")


def _execute_request(req: dict[str, Any]) -> dict[str, Any]:
    req_id = req.get("id")
    op = req.get("op")
    args = req.get("args")
    if not isinstance(op, str) or not op:
        return {"id": req_id, "ok": False, "error": {"code": "INVALID_ARGUMENT", "message": "缺少 op 字段。"}}
    if args is None:
        args = {}
    if not isinstance(args, dict):
        return {"id": req_id, "ok": False, "error": {"code": "INVALID_ARGUMENT", "message": "args 必须是对象。"}}

    cwd = req.get("cwd")
    env_overrides = req.get("env")
    prev_cwd = os.getcwd()
    saved_env: dict[str, str | None] = {}
    try:
        if isinstance(cwd, str) and cwd:
            os.chdir(cwd)
        if isinstance(env_overrides, dict):
            for k, v in env_overrides.items():
                if not isinstance(k, str):
                    continue
                saved_env[k] = os.environ.get(k)
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = str(v)
        result = _dispatch(op, args)
        return {"id": req_id, "ok": True, "result": result}
    except EngineError as err:
        return {
            "id": req_id,
            "ok": False,
            "error": {"code": err.code, "message": err.message_zh, **({"field": err.field} if err.field else {})},
        }
    except Exception as err:
        return {
            "id": req_id,
            "ok": False,
            "error": {"code": "WORKER_ERROR", "message": f"{type(err).__name__}: {str(err)[:300]}"},
        }
    finally:
        try:
            os.chdir(prev_cwd)
        except OSError:
            pass
        for k, old_v in saved_env.items():
            if old_v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = old_v


def _can_use_fork() -> bool:
    """仅在单线程且未加载多线程原生数值库时允许 fork；预热后默认进程内执行（由 Gateway 池隔离）。"""
    return _should_use_fork(2, 2)


def _handle_with_fork(req: dict[str, Any]) -> bytes:
    global _ACTIVE_CHILD_PID
    r_fd, w_fd = os.pipe()
    with suppress(OSError, ValueError):
        sys.stdout.flush()
    with suppress(OSError, ValueError):
        sys.stderr.flush()
    try:
        pid = os.fork()
    except OSError:
        with suppress(OSError):
            os.close(r_fd)
        with suppress(OSError):
            os.close(w_fd)
        raise
    if pid == 0:
        _ACTIVE_CHILD_PID = None
        if hasattr(os, "setpgrp"):
            try:
                os.setpgrp()
            except OSError:
                pass
        if hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
        os.close(r_fd)
        try:
            resp = _execute_request(req)
            payload = (json.dumps(resp, ensure_ascii=False, allow_nan=False, default=str) + "\n").encode("utf-8")
        except Exception as err:
            fallback = {
                "id": req.get("id"),
                "ok": False,
                "error": {"code": "WORKER_SERIALIZE_ERROR", "message": f"{type(err).__name__}: {str(err)[:300]}"},
            }
            payload = (json.dumps(fallback, ensure_ascii=False) + "\n").encode("utf-8")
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
    _ACTIVE_CHILD_PID = pid
    os.close(w_fd)
    chunks: list[bytes] = []
    try:
        while True:
            try:
                chunk = os.read(r_fd, 65536)
            except InterruptedError:
                continue
            if not chunk:
                break
            chunks.append(chunk)
    finally:
        with suppress(OSError):
            os.close(r_fd)
        while True:
            try:
                os.waitpid(pid, 0)
                break
            except InterruptedError:
                continue
            except ChildProcessError:
                break
        _ACTIVE_CHILD_PID = None
    raw = b"".join(chunks)
    if not raw:
        fallback = {
            "id": req.get("id"),
            "ok": False,
            "error": {"code": "WORKER_CRASHED", "message": "子进程异常退出，未返回结果。"},
        }
        return (json.dumps(fallback, ensure_ascii=False) + "\n").encode("utf-8")
    return raw


def main() -> int:
    global _IN_WORKER_LOOP
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_sigterm)
    _prewarm()
    in_buf = sys.stdin.buffer
    out_buf = sys.stdout.buffer
    ready_line = json.dumps({"ready": True, "pid": os.getpid(), "fork": _can_use_fork()}, ensure_ascii=False)
    out_buf.write((ready_line + "\n").encode("utf-8"))
    out_buf.flush()

    _IN_WORKER_LOOP = True
    try:
        for raw_bytes in in_buf:
            line = raw_bytes.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                if not isinstance(req, dict):
                    raise ValueError("request must be a JSON object")
            except Exception as err:
                err_resp = {"id": None, "ok": False, "error": {"code": "INVALID_JSON", "message": str(err)[:200]}}
                out_buf.write((json.dumps(err_resp, ensure_ascii=False) + "\n").encode("utf-8"))
                out_buf.flush()
                continue

            if req.get("op") in _ECON_PREWARM_OPS and not _ECON_PREWARMED:
                _prewarm_econ()

            if _can_use_fork():
                out_buf.write(_handle_with_fork(req))
                out_buf.flush()
            else:
                resp = _execute_request(req)
                out_buf.write((json.dumps(resp, ensure_ascii=False, allow_nan=False, default=str) + "\n").encode("utf-8"))
                out_buf.flush()
    finally:
        _IN_WORKER_LOOP = False
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
