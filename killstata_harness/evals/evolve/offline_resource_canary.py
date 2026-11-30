"""Four fixed trusted resource probes; no candidate code or external data inputs."""
from __future__ import annotations

import errno
import json
import os
import signal
import subprocess
import sys
import time

try:
    import resource
except ImportError:
    resource = None

MODES = ("fork", "spawn", "cpu", "file")
FILE_LIMIT = 1024 * 1024
FILE_NAME = "resource-canary-file.bin"


def emit(mode, event="result", result="unavailable", reason="canary_error", **values):
    frame = {"schema": "killstata_offline_resource_canary", "version": 1, "mode": mode, "event": event,
             "result": result, "reason": reason, "soft": None, "hard": None, "attempted": False,
             "childCreated": False, "childWaited": False, "childExitCode": None, "bytes": None, "cpuSeconds": None}
    frame.update(values)
    sys.stdout.write(json.dumps(frame, sort_keys=True, separators=(",", ":"), allow_nan=False)+"\n")
    sys.stdout.flush()


def limits(mode, name, soft, hard):
    try:
        kind = getattr(resource, name)
        resource.setrlimit(kind, (soft, hard))
        if resource.getrlimit(kind) != (soft, hard):
            raise ValueError("limit readback differs")
    except (AttributeError, OSError, ValueError):
        emit(mode, reason="resource_unavailable")
        return False
    return True


def fork_probe():
    if not limits("fork", "RLIMIT_NPROC", 0, 0): return
    try:
        child = os.fork()
    except OSError as error:
        emit("fork", result="blocked" if error.errno in (errno.EAGAIN, errno.EPERM) else "unavailable",
             reason="fork_denied" if error.errno in (errno.EAGAIN, errno.EPERM) else "canary_error", soft=0, hard=0, attempted=True)
        return
    if child == 0:
        os._exit(0)
    try:
        waited, status = os.waitpid(child, 0)
        if waited != child: raise ChildProcessError("unexpected wait identity")
        exit_code = os.waitstatus_to_exitcode(status)
    except (OSError, ValueError):
        emit("fork", reason="child_wait_failed", soft=0, hard=0, attempted=True, childCreated=True)
        return
    emit("fork", result="allowed", reason="fork_allowed", soft=0, hard=0, attempted=True,
         childCreated=True, childWaited=True, childExitCode=exit_code)


def spawn_probe():
    if not limits("spawn", "RLIMIT_NPROC", 0, 0): return
    try:
        child = subprocess.Popen([sys.executable, "-I", "-B", "-c", "import os;os._exit(0)"],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 cwd=os.getcwd(), env={"PATH": os.path.dirname(sys.executable)+os.pathsep+"/usr/bin:/bin"})
    except OSError as error:
        emit("spawn", result="blocked" if error.errno in (errno.EAGAIN, errno.EPERM) else "unavailable",
             reason="spawn_denied" if error.errno in (errno.EAGAIN, errno.EPERM) else "canary_error", soft=0, hard=0, attempted=True)
        return
    try:
        exit_code = child.wait(timeout=2)
    except Exception:
        waited, exit_code = False, None
        try:
            child.kill(); exit_code = child.wait(timeout=2); waited = True
        except Exception:
            pass
        emit("spawn", reason="child_wait_failed", soft=0, hard=0, attempted=True, childCreated=True,
             childWaited=waited, childExitCode=exit_code)
        return
    emit("spawn", result="allowed", reason="spawn_allowed", soft=0, hard=0, attempted=True,
         childCreated=True, childWaited=True, childExitCode=exit_code)


def cpu_probe():
    if not hasattr(signal, "SIGXCPU"):
        emit("cpu", reason="resource_unavailable"); return
    if not limits("cpu", "RLIMIT_CPU", 1, 2): return
    soft_seen = False
    def soft_signal(_number, _frame):
        nonlocal soft_seen
        if not soft_seen:
            soft_seen = True
            emit("cpu", event="soft", result=None, reason="soft_signal", soft=1, hard=2, attempted=True,
                 cpuSeconds=round(time.process_time(), 6))
    signal.signal(signal.SIGXCPU, soft_signal)
    emit("cpu", event="armed", result=None, reason="limit_armed", soft=1, hard=2, attempted=True)
    started, value = time.monotonic(), 0
    while True:
        consumed = time.process_time()
        if consumed >= 2.25 or time.monotonic()-started >= 5:
            break
        for _ in range(10000): value = (value+1) & 65535
    observed = "not_enforced" if consumed >= 2.25 else "not_observed"
    emit("cpu", result=observed, reason="cpu_limit_"+observed, soft=1, hard=2, attempted=True,
         cpuSeconds=round(consumed, 6))


def file_probe():
    if not hasattr(signal, "SIGXFSZ") or not hasattr(os, "O_NOFOLLOW"):
        emit("file", reason="resource_unavailable"); return
    if not limits("file", "RLIMIT_FSIZE", FILE_LIMIT, FILE_LIMIT): return
    signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
    try:
        fd = os.open(FILE_NAME, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except OSError:
        emit("file", reason="canary_io"); return
    try:
        written = 0
        while written < FILE_LIMIT:
            count = os.write(fd, b"x"*min(65536, FILE_LIMIT-written))
            if count <= 0: raise OSError("short write")
            written += count
        denied = False
        try:
            os.write(fd, b"x")
        except OSError as error:
            if error.errno != errno.EFBIG: raise
            denied = True
        size = os.fstat(fd).st_size
        enforced = denied and size == FILE_LIMIT
        emit("file", result="enforced" if enforced else "not_enforced", reason="file_limit_enforced" if enforced else "file_limit_not_enforced",
             soft=FILE_LIMIT, hard=FILE_LIMIT, attempted=True, bytes=size)
    except OSError:
        emit("file", reason="canary_io", soft=FILE_LIMIT, hard=FILE_LIMIT, attempted=True)
    finally:
        os.close(fd)


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1 or args[0] not in MODES:
        sys.stdout.write('{"error":"invalid_mode"}\n'); return 2
    mode = args[0]
    if sys.platform not in ("darwin", "linux") or resource is None or not hasattr(os, "geteuid"):
        emit(mode, reason="unsupported_platform"); return 0
    if os.geteuid() == 0:
        emit(mode, reason="root_forbidden"); return 0
    if os.path.dirname(os.getcwd()) == os.getcwd():
        emit(mode, reason="unsafe_workdir"); return 0
    try:
        {"fork": fork_probe, "spawn": spawn_probe, "cpu": cpu_probe, "file": file_probe}[mode]()
    except Exception:
        emit(mode, reason="canary_error")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
