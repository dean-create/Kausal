"""Read-only facts for one PID; never establishes ownership or permission to signal."""
from __future__ import annotations

import ctypes
import errno
import sys
import time


class _ProcBsdInfo(ctypes.Structure):
    _fields_ = [
        (name, ctypes.c_uint32) for name in (
            "pbi_flags", "pbi_status", "pbi_xstatus", "pbi_pid", "pbi_ppid", "pbi_uid", "pbi_gid",
            "pbi_ruid", "pbi_rgid", "pbi_svuid", "pbi_svgid", "rfu_1")
    ] + [("pbi_comm", ctypes.c_char*16), ("pbi_name", ctypes.c_char*32)] + [
        (name, ctypes.c_uint32) for name in ("pbi_nfiles", "pbi_pgid", "pbi_pjobc", "e_tdev", "e_tpgid")
    ] + [("pbi_nice", ctypes.c_int32), ("pbi_start_tvsec", ctypes.c_uint64), ("pbi_start_tvusec", ctypes.c_uint64)]


class _RusageInfoV0(ctypes.Structure):
    _fields_ = [("ri_uuid", ctypes.c_uint8*16)] + [
        (name, ctypes.c_uint64) for name in (
            "ri_user_time", "ri_system_time", "ri_pkg_idle_wkups", "ri_interrupt_wkups", "ri_pageins",
            "ri_wired_size", "ri_resident_size", "ri_phys_footprint", "ri_proc_start_abstime", "ri_proc_exit_abstime")
    ]


class _MachTimebaseInfo(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


class _Unavailable(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _abi_ok():
    return (sys.byteorder == "little" and ctypes.sizeof(ctypes.c_void_p) == 8 and ctypes.sizeof(ctypes.c_int) == 4
            and ctypes.sizeof(_ProcBsdInfo) == 136 and ctypes.alignment(_ProcBsdInfo) == 8
            and [_ProcBsdInfo.pbi_pid.offset, _ProcBsdInfo.pbi_ppid.offset, _ProcBsdInfo.pbi_uid.offset,
                 _ProcBsdInfo.pbi_start_tvsec.offset, _ProcBsdInfo.pbi_start_tvusec.offset] == [12, 16, 20, 120, 128]
            and ctypes.sizeof(_RusageInfoV0) == 96 and ctypes.alignment(_RusageInfoV0) == 8
            and [_RusageInfoV0.ri_user_time.offset, _RusageInfoV0.ri_system_time.offset,
                 _RusageInfoV0.ri_proc_start_abstime.offset, _RusageInfoV0.ri_proc_exit_abstime.offset] == [16, 24, 80, 88]
            and ctypes.sizeof(_MachTimebaseInfo) == 8)


def _load_native():
    # Local SDK libproc.h: proc_pid_rusage takes an opaque rusage_info_t* (void**).
    proc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    proc.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
    proc.proc_pidinfo.restype = ctypes.c_int
    proc.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)]
    proc.proc_pid_rusage.restype = ctypes.c_int
    mach = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    mach.mach_timebase_info.argtypes = [ctypes.POINTER(_MachTimebaseInfo)]
    mach.mach_timebase_info.restype = ctypes.c_int
    return proc, mach


def _kernel_error():
    code = ctypes.get_errno()
    return "permission_denied" if code in (errno.EPERM, errno.EACCES) else "process_unavailable" if code in (errno.ESRCH, errno.ENOENT) else "kernel_read_unavailable"


def _bsd(proc, pid):
    value = _ProcBsdInfo()
    ctypes.set_errno(0)
    returned = proc.proc_pidinfo(pid, 3, 0, ctypes.byref(value), ctypes.sizeof(value))
    if returned <= 0: raise _Unavailable(_kernel_error())
    if returned != ctypes.sizeof(value): raise _Unavailable("structure_unavailable")
    return value


def _usage(proc, pid):
    value = _RusageInfoV0()
    ctypes.set_errno(0)
    buffer = ctypes.cast(ctypes.byref(value), ctypes.POINTER(ctypes.c_void_p))
    if proc.proc_pid_rusage(pid, 0, buffer) != 0: raise _Unavailable(_kernel_error())
    if value.ri_proc_exit_abstime: raise _Unavailable("process_unavailable")
    if not value.ri_proc_start_abstime: raise _Unavailable("kernel_facts_invalid")
    return value


def _bsd_identity(value, pid):
    if value.pbi_pid != pid: raise _Unavailable("identity_changed")
    if value.pbi_ppid > 2**31-1 or value.pbi_start_tvusec >= 1000000: raise _Unavailable("kernel_facts_invalid")
    start = value.pbi_start_tvsec*1000000+value.pbi_start_tvusec
    if not start: raise _Unavailable("kernel_facts_invalid")
    return value.pbi_pid, value.pbi_ppid, value.pbi_uid, start


def _clock():
    value = time.monotonic_ns()
    if type(value) is not int or value < 0: raise _Unavailable("clock_unavailable")
    return value


def sample_process(pid):
    """Return a bounded, closed fact record; Linux and other platforms stay unavailable."""
    valid = type(pid) is int and 1 <= pid <= 2**31-1
    platform = "darwin" if sys.platform == "darwin" else "linux" if sys.platform == "linux" else "other"
    facts = {"schema": "killstata_process_cpu_facts", "version": 1, "platform": platform, "pid": pid if valid else None,
             "ppid": None, "uid": None, "startKey": None, "kernelUserSystemCpuNs": None, "sampleMonotonicNs": None,
             "status": "unavailable", "reasonCode": None}
    if not valid:
        facts["reasonCode"] = "invalid_pid"; return facts
    if platform != "darwin":
        facts["reasonCode"] = "platform_unavailable"; return facts
    if not _abi_ok():
        facts["reasonCode"] = "abi_unavailable"; return facts
    try:
        proc, mach = _load_native()
    except Exception:
        facts["reasonCode"] = "libproc_unavailable"; return facts
    try:
        timebase = _MachTimebaseInfo()
        if mach.mach_timebase_info(ctypes.byref(timebase)) != 0 or not timebase.numer or not timebase.denom:
            raise _Unavailable("timebase_unavailable")
        before_clock = _clock()
        before = _bsd_identity(_bsd(proc, pid), pid)
        first, last = _usage(proc, pid), _usage(proc, pid)
        after = _bsd_identity(_bsd(proc, pid), pid)
        after_clock = _clock()
        if before != after or first.ri_proc_start_abstime != last.ri_proc_start_abstime:
            raise _Unavailable("identity_changed")
        if last.ri_user_time < first.ri_user_time or last.ri_system_time < first.ri_system_time:
            raise _Unavailable("cpu_not_monotonic")
        if after_clock < before_clock: raise _Unavailable("clock_unavailable")
        # XNU fills these from Mach recount counters; QA1398 supplies the timebase conversion.
        cpu_ns = (int(last.ri_user_time)+int(last.ri_system_time))*int(timebase.numer)//int(timebase.denom)
        facts.update(ppid=after[1], uid=after[2], startKey=str(after[3]), kernelUserSystemCpuNs=str(cpu_ns),
                     sampleMonotonicNs=str(after_clock), status="sampled")
    except _Unavailable as error:
        facts["reasonCode"] = error.code
    except Exception:
        facts["reasonCode"] = "kernel_read_unavailable"
    return facts
