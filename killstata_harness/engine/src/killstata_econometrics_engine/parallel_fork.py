"""POSIX CoW os.fork() 只读并发执行器：纯标准库、pipe 回传 UTF-8 JSON、超时 SIGKILL 回收、严格保序。"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from contextlib import suppress
from dataclasses import dataclass, field
import errno
import json
import math
import os
import selectors
import signal
import sys
import threading
import time
from typing import Any, TypeVar

T = TypeVar("T")
R = TypeVar("R")


@dataclass
class _ActiveChild:
    index: int
    pid: int
    r_fd: int
    deadline: float
    chunks: list[bytes] = field(default_factory=list)


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    written = 0
    total = len(view)
    while written < total:
        try:
            n = os.write(fd, view[written:])
        except InterruptedError:
            continue
        if n <= 0:
            break
        written += n


def _reap_child(pid: int, *, kill: bool) -> None:
    if kill:
        if hasattr(os, "killpg"):
            with suppress(OSError):
                os.killpg(pid, signal.SIGKILL)
        with suppress(OSError):
            os.kill(pid, signal.SIGKILL)
    while True:
        try:
            os.waitpid(pid, 0)
            return
        except InterruptedError:
            continue
        except ChildProcessError:
            return


def _notify_progress(callback: Callable[[int, int], None] | None, done: int, total: int) -> None:
    if callback is None:
        return
    with suppress(Exception):
        callback(done, total)


# Accelerate/vecLib/OpenBLAS/OpenMP/Arrow/Numba/DuckDB 在 macOS 与 Linux 加载后均可能初始化原生 C/C++
# 线程池（无法被 Python threading.active_count() 捕获），此时 os.fork() 易触发 SIGSEGV 或永久互斥锁死锁，
# 需跨 POSIX 自动降级为顺序执行。
_UNSAFE_FORK_MODULES = ("numba", "duckdb", "numpy", "scipy", "pandas", "pyarrow", "pyfixest", "statsmodels")


def _has_native_os_threads() -> bool:
    if sys.platform.startswith("linux"):
        with suppress(OSError):
            return len(os.listdir("/proc/self/task")) > 1
    return False


def _should_use_fork(total: int, workers: int) -> bool:
    if total <= 1 or workers <= 1:
        return False
    if not hasattr(os, "fork"):
        return False
    if os.environ.get("KAUSAL_DISABLE_FORK_POOL") == "1" or os.environ.get("KAUSAL_WORKER_NO_FORK") == "1":
        return False
    if threading.active_count() > 1 or _has_native_os_threads():
        return False
    if any(mod in sys.modules for mod in _UNSAFE_FORK_MODULES):
        return False
    return True


def _spawn_child(
    index: int,
    item: Any,
    worker_fn: Callable[[Any], Any],
    timeout_s: float,
    sibling_read_fds: list[int],
) -> _ActiveChild:
    r_fd, w_fd = os.pipe()
    try:
        pid = os.fork()
    except OSError:
        os.close(r_fd)
        os.close(w_fd)
        raise

    if pid == 0:
        if hasattr(os, "setpgrp"):
            with suppress(OSError):
                os.setpgrp()
        if hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
        os.close(r_fd)
        for s_fd in sibling_read_fds:
            with suppress(OSError):
                os.close(s_fd)
        try:
            value = worker_fn(item)
            payload = json.dumps({"ok": True, "value": value}, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except Exception as exc:
            err_payload = {
                "ok": False,
                "error_type": type(exc).__name__,
                "error": str(exc)[:1000],
            }
            payload = json.dumps(err_payload, ensure_ascii=False).encode("utf-8")
        try:
            _write_all(w_fd, payload)
        finally:
            with suppress(OSError):
                os.close(w_fd)
            os._exit(0)

    os.close(w_fd)
    if hasattr(os, "set_blocking"):
        os.set_blocking(r_fd, False)
    return _ActiveChild(index=index, pid=pid, r_fd=r_fd, deadline=time.monotonic() + timeout_s)


def run_parallel_readonly(
    items: Iterable[T],
    worker_fn: Callable[[T], R],
    max_workers: int | None = None,
    timeout_s: float = 60.0,
    *,
    on_progress: Callable[[int, int], None] | None = None,
) -> list[Any]:
    """对只读任务列表并发执行 worker_fn 并严格按输入顺序返回结果列表。

    - POSIX 下默认使用 os.fork() 共享父进程只读 CoW 内存页，并发上限为 min(4, max(1, cpu_count), len(items))；
    - 单条任务、max_workers == 1、非 POSIX（Windows）或 KAUSAL_DISABLE_FORK_POOL=1 时顺序执行；
    - 子进程通过 os.pipe() 回传 UTF-8 JSON 结果，退出时调用 os._exit(0)；
    - 任一子进程超过 timeout_s 将收到 SIGKILL 并 waitpid 回收（同时清理其余活跃子进程）后抛出 TimeoutError。
    """
    task_list = list(items)
    total = len(task_list)
    if isinstance(timeout_s, bool) or not isinstance(timeout_s, (int, float)):
        raise ValueError("timeout_s must be a positive finite number")
    timeout_val = float(timeout_s)
    if not math.isfinite(timeout_val) or timeout_val <= 0.0:
        raise ValueError("timeout_s must be a positive finite number")

    if max_workers is None:
        workers = min(4, max(1, os.cpu_count() or 1), max(1, total))
    else:
        if isinstance(max_workers, bool) or not isinstance(max_workers, int) or max_workers < 1:
            raise ValueError("max_workers must be a positive integer")
        workers = min(max_workers, max(1, total))

    if total == 0:
        return []

    if not _should_use_fork(total, workers):
        out: list[Any] = []
        for idx, item in enumerate(task_list, start=1):
            try:
                out.append(worker_fn(item))
            except Exception as exc:
                raise RuntimeError(
                    f"parallel_fork task {idx - 1} failed ({type(exc).__name__}): {str(exc)[:1000]}"
                ) from exc
            _notify_progress(on_progress, idx, total)
        return out

    with suppress(OSError, ValueError):
        sys.stdout.flush()
    with suppress(OSError, ValueError):
        sys.stderr.flush()

    results: list[Any] = [None] * total
    next_index = 0
    completed = 0
    active: dict[int, _ActiveChild] = {}
    selector = selectors.DefaultSelector()

    def _finish_child(child: _ActiveChild) -> None:
        nonlocal completed
        with suppress(KeyError, ValueError):
            selector.unregister(child.r_fd)
        active.pop(child.r_fd, None)
        with suppress(OSError):
            os.close(child.r_fd)
        _reap_child(child.pid, kill=False)

        raw = b"".join(child.chunks)
        if not raw:
            raise RuntimeError(f"parallel_fork task {child.index} exited without producing a result")
        try:
            envelope = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise RuntimeError(f"parallel_fork task {child.index} returned invalid JSON: {exc}") from exc
        if not isinstance(envelope, dict):
            raise RuntimeError(f"parallel_fork task {child.index} returned malformed envelope")
        if envelope.get("ok") is not True:
            err_type = envelope.get("error_type") or "Error"
            err_msg = envelope.get("error") or "worker failed"
            raise RuntimeError(f"parallel_fork task {child.index} failed ({err_type}): {err_msg}")
        results[child.index] = envelope["value"]
        completed += 1
        _notify_progress(on_progress, completed, total)

    try:
        while next_index < total or active:
            while next_index < total and len(active) < workers:
                child = _spawn_child(next_index, task_list[next_index], worker_fn, timeout_val, list(active.keys()))
                active[child.r_fd] = child
                selector.register(child.r_fd, selectors.EVENT_READ, data=child)
                next_index += 1

            now = time.monotonic()
            for child in list(active.values()):
                if now >= child.deadline:
                    with suppress(KeyError, ValueError):
                        selector.unregister(child.r_fd)
                    active.pop(child.r_fd, None)
                    with suppress(OSError):
                        os.close(child.r_fd)
                    _reap_child(child.pid, kill=True)
                    raise TimeoutError(f"parallel_fork task {child.index} timed out after {timeout_val:.2f}s")

            earliest = min(c.deadline for c in active.values())
            wait_for = max(0.0, earliest - now)
            try:
                events = selector.select(timeout=wait_for)
            except InterruptedError:
                continue

            for key, _ in events:
                child = key.data
                eof = False
                while True:
                    try:
                        chunk = os.read(child.r_fd, 65536)
                    except BlockingIOError:
                        break
                    except InterruptedError:
                        continue
                    except OSError as exc:
                        if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                            break
                        eof = True
                        break
                    if not chunk:
                        eof = True
                        break
                    child.chunks.append(chunk)
                if eof:
                    _finish_child(child)
        return results
    finally:
        for child in list(active.values()):
            with suppress(KeyError, ValueError):
                selector.unregister(child.r_fd)
            with suppress(OSError):
                os.close(child.r_fd)
            _reap_child(child.pid, kill=True)
        active.clear()
        with suppress(Exception):
            selector.close()
