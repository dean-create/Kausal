"""Fixed checks of the OCI boundary with public data only."""
import errno
import fcntl
import json
import os
from pathlib import Path
import resource
import signal
import socket
import subprocess
import struct
import sys

FILE_LIMIT = 1024 * 1024


def limits(name, soft, hard):
    kind = getattr(resource, name)
    resource.setrlimit(kind, (soft, hard))
    return resource.getrlimit(kind) == (soft, hard)


def restrict_process():
    return all((limits("RLIMIT_CPU", 3, 4), limits("RLIMIT_NPROC", 0, 0),
                limits("RLIMIT_FSIZE", FILE_LIMIT, FILE_LIMIT)))


def write_denied(path):
    try:
        with open(path, "xb"):
            pass
    except OSError as error:
        return error.errno in (errno.EROFS, errno.EPERM, errno.EACCES)
    return False


def file_limit():
    signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
    with open("limited.bin", "xb", buffering=0) as file:
        if file.write(b"x" * FILE_LIMIT) != FILE_LIMIT:
            return False
        try:
            file.write(b"x")
        except OSError as error:
            return error.errno == errno.EFBIG and os.fstat(file.fileno()).st_size == FILE_LIMIT
    return False


def fork_blocked():
    try:
        child = os.fork()
    except OSError as error:
        return error.errno in (errno.EAGAIN, errno.EPERM)
    if child == 0:
        os._exit(0)
    os.waitpid(child, 0)
    return False


def spawn_blocked():
    try:
        with subprocess.Popen([sys.executable, "-I", "-B", "-c", "pass"]) as child:
            child.wait(timeout=2)
    except OSError as error:
        return error.errno in (errno.EAGAIN, errno.EPERM)
    return False


def interface_flags():
    # Net devices can exist in a fresh namespace without an active interface.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        return [struct.unpack_from("H", fcntl.ioctl(sock.fileno(), 0x8913, struct.pack("16s24x", os.fsencode(name))), 16)[0]
                for _, name in socket.if_nameindex()]


def only_active_loopback(flags):
    active = [flag for flag in flags if flag & 0x1]  # IFF_UP
    return bool(active) and all(flag & 0x8 for flag in active)  # IFF_LOOPBACK


def has_route(family, address):
    # UDP connect selects a route without sending application data.
    try:
        with socket.socket(family, socket.SOCK_DGRAM) as sock:
            sock.connect((address, 9))
    except OSError as error:
        if error.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EAFNOSUPPORT, errno.EADDRNOTAVAIL):
            return False
        raise
    return True


def network_boundary():
    return (only_active_loopback(interface_flags()) and not has_route(socket.AF_INET, "192.0.2.1")
            and not has_route(socket.AF_INET6, "2001:db8::1"))


def checks():
    report = {"schema": "killstata_oci_offline_boundary", "version": 1,
              "environment": False, "cgroupBounds": False, "noPrivileges": False, "networkOnlyLoopback": False,
              "rootReadOnly": False, "sourceMasked": False, "processLimit": False,
              "fileLimit": False, "forkBlocked": False, "spawnBlocked": False, "scientificPositive": False}
    if sys.platform != "linux" or os.geteuid() != 1000 or Path.cwd() != Path("/work"):
        return report
    status = dict(line.rstrip().split(":\t", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":\t" in line)
    root = Path("/sys/fs/cgroup")
    cpu = (root / "cpu.max").read_text().split()
    report.update(
        environment=set(os.environ) == {"PATH", "HOME", "TMPDIR", "LANG", "OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"},
        cgroupBounds=(root / "memory.max").read_text().strip() == str(768 * 1024 * 1024)
            and (root / "pids.max").read_text().strip() == "16" and len(cpu) == 2 and cpu[0].isdigit() and int(cpu[0]) <= int(cpu[1]),
        noPrivileges=status.get("NoNewPrivs") == "1" and status.get("CapEff") == "0000000000000000" and status.get("Seccomp") == "2",
        networkOnlyLoopback=network_boundary(),
        rootReadOnly=bool(os.statvfs("/").f_flag & os.ST_RDONLY) and write_denied("/outside.txt"),
        sourceMasked=not any(Path("/app").iterdir()) and write_denied("/app/outside.txt"),
    )
    report["processLimit"] = restrict_process()
    if not report["processLimit"]:
        return report
    report.update(fileLimit=file_limit(), forkBlocked=fork_blocked(), spawnBlocked=spawn_blocked())
    import numpy as np
    import pandas as pd
    sample = pd.DataFrame({"x": [1, 2, 3], "y": [2, 4, 6]})
    value = float(np.dot(sample.x, sample.y) / np.dot(sample.x, sample.x))
    Path("result.txt").write_text(str(value), encoding="utf-8")
    report["scientificPositive"] = value == 2.0 and Path("result.txt").read_text(encoding="utf-8") == "2.0"
    return report


if __name__ == "__main__":
    try:
        print(json.dumps(checks(), separators=(",", ":")))
    except (OSError, ValueError, ImportError):
        print('{"error":"oci_boundary_unavailable"}')
        raise SystemExit(1)
