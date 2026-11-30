"""单PID只读事实的ABI/kernel替身测试；不采样self或任何真实进程。"""
import ctypes
import errno
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

FIELDS = set("schema version platform pid ppid uid startKey kernelUserSystemCpuNs sampleMonotonicNs status reasonCode".split())


def load_module(monkeypatch):
    file = Path(__file__).with_name("owned_process_cpu.py")
    assert file.is_file(), "readonly process sampler implementation is missing"
    spec = importlib.util.spec_from_file_location("_owned_process_cpu_unit", file)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    monkeypatch.setattr(module.sys, "platform", "darwin")
    return module


@pytest.fixture(autouse=True)
def no_native_library(monkeypatch):
    attempted = []
    def forbidden(*args, **kwargs):
        attempted.append((args, kwargs)); raise AssertionError("real CDLL forbidden in unit")
    monkeypatch.setattr(ctypes, "CDLL", forbidden)
    yield
    assert not attempted, "test attempted to load a real native library"


class Kernel:
    def __init__(self, module):
        self.module, self.calls = module, []
        self.bsd = [dict(pid=1234, ppid=42, uid=501, sec=1700000000, usec=123456)]*2
        self.usage = [dict(user=100, system=20, start=777, exit=0), dict(user=110, system=30, start=777, exit=0)]
        self.timebase = (125, 3); self.bsd_error = None; self.short = None; self.usage_error = None; self.timebase_error = False

    def proc_pidinfo(self, pid, flavor, argument, buffer, size):
        self.calls.append(("bsd", pid, flavor, argument, size))
        if self.bsd_error:
            ctypes.set_errno(self.bsd_error); return 0
        if self.short is not None: return self.short
        value = self.bsd.pop(0)
        target = ctypes.cast(buffer, ctypes.POINTER(self.module._ProcBsdInfo)).contents
        for field, key in (("pbi_pid", "pid"), ("pbi_ppid", "ppid"), ("pbi_uid", "uid"), ("pbi_start_tvsec", "sec"), ("pbi_start_tvusec", "usec")):
            setattr(target, field, value[key])
        target.pbi_comm = b"PRIVATE_NAME"; target.pbi_name = b"PRIVATE_COMMAND"
        return ctypes.sizeof(target)

    def proc_pid_rusage(self, pid, flavor, buffer):
        self.calls.append(("usage", pid, flavor))
        if self.usage_error:
            ctypes.set_errno(self.usage_error); return -1
        value = self.usage.pop(0)
        target = ctypes.cast(buffer, ctypes.POINTER(self.module._RusageInfoV0)).contents
        target.ri_user_time = value["user"]; target.ri_system_time = value["system"]
        target.ri_proc_start_abstime = value["start"]; target.ri_proc_exit_abstime = value["exit"]
        target.ri_resident_size = 987654321
        return 0

    def mach_timebase_info(self, buffer):
        self.calls.append(("timebase",))
        if self.timebase_error: return 5
        target = ctypes.cast(buffer, ctypes.POINTER(self.module._MachTimebaseInfo)).contents
        target.numer, target.denom = self.timebase
        return 0


def setup_kernel(monkeypatch):
    module = load_module(monkeypatch); kernel = Kernel(module)
    monkeypatch.setattr(module, "_load_native", lambda: (kernel, kernel))
    times = iter([9007199254741001, 9007199254742001])
    monkeypatch.setattr(module.time, "monotonic_ns", lambda: next(times))
    return module, kernel


def unavailable(result, code):
    assert set(result) == FIELDS and result["status"] == "unavailable" and result["reasonCode"] == code
    assert all(result[key] is None for key in ("ppid", "uid", "startKey", "kernelUserSystemCpuNs", "sampleMonotonicNs"))
    assert "PRIVATE_" not in json.dumps(result)


@pytest.mark.parametrize("scale", [(1, 1), (125, 3)])
def test_closed_facts_integer_ns_and_target_only_calls(monkeypatch, scale):
    module, kernel = setup_kernel(monkeypatch); kernel.timebase = scale
    user, system = 2**63+7, 2**63+11
    kernel.usage = [dict(user=user, system=system, start=777, exit=0), dict(user=user+3, system=system+5, start=777, exit=0)]
    result = module.sample_process(1234)
    assert set(result) == FIELDS and result["schema"] == "killstata_process_cpu_facts" and result["version"] == 1
    assert result["status"] == "sampled" and result["reasonCode"] is None
    assert (result["pid"], result["ppid"], result["uid"]) == (1234, 42, 501)
    assert result["startKey"] == "1700000000123456"
    assert result["kernelUserSystemCpuNs"] == str((user+system+8)*scale[0]//scale[1])
    assert result["sampleMonotonicNs"] == "9007199254742001"
    assert [call[0] for call in kernel.calls] == ["timebase", "bsd", "usage", "usage", "bsd"]
    assert all(call[1] == 1234 for call in kernel.calls if call[0] != "timebase")
    assert "PRIVATE_" not in json.dumps(result) and "resident" not in json.dumps(result)


def test_exact_sdk_layout_and_binding_uses_opaque_buffer(monkeypatch):
    module = load_module(monkeypatch)
    assert ctypes.sizeof(module._ProcBsdInfo) == 136 and ctypes.alignment(module._ProcBsdInfo) == 8
    assert [getattr(module._ProcBsdInfo, name).offset for name in ("pbi_pid", "pbi_ppid", "pbi_uid", "pbi_start_tvsec", "pbi_start_tvusec")] == [12, 16, 20, 120, 128]
    assert ctypes.sizeof(module._RusageInfoV0) == 96 and module._RusageInfoV0.ri_proc_start_abstime.offset == 80
    assert ctypes.sizeof(module._MachTimebaseInfo) == 8
    class Function: pass
    proc = SimpleNamespace(proc_pidinfo=Function(), proc_pid_rusage=Function())
    mach = SimpleNamespace(mach_timebase_info=Function()); calls = []
    def library(file, **options): calls.append((file, options)); return proc if file.endswith("libproc.dylib") else mach
    monkeypatch.setattr(module.ctypes, "CDLL", library)
    assert module._load_native() == (proc, mach)
    assert proc.proc_pidinfo.argtypes == [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
    assert proc.proc_pid_rusage.argtypes == [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)]
    assert mach.mach_timebase_info.argtypes == [ctypes.POINTER(module._MachTimebaseInfo)]
    assert proc.proc_pidinfo.restype is ctypes.c_int and proc.proc_pid_rusage.restype is ctypes.c_int
    assert mach.mach_timebase_info.restype is ctypes.c_int
    assert all(options == {"use_errno": True} for _, options in calls)


def test_unavailable_abi_never_loads_native(monkeypatch):
    module = load_module(monkeypatch)
    monkeypatch.setattr(module, "_abi_ok", lambda: False)
    monkeypatch.setattr(module, "_load_native", lambda: pytest.fail("unsupported ABI must not load"))
    unavailable(module.sample_process(1234), "abi_unavailable")


@pytest.mark.parametrize("pid", [None, False, True, 0, -1, 1.0, "1234", 2**31])
def test_invalid_pid_never_loads_or_queries(monkeypatch, pid):
    module = load_module(monkeypatch)
    monkeypatch.setattr(module, "_load_native", lambda: pytest.fail("must not load for invalid PID"))
    result = module.sample_process(pid); unavailable(result, "invalid_pid"); assert result["pid"] is None


@pytest.mark.parametrize("platform", ["linux", "win32", "PRIVATE_PLATFORM"])
def test_other_platforms_are_fixed_unavailable_without_guessing_ps(monkeypatch, platform):
    module = load_module(monkeypatch); monkeypatch.setattr(module.sys, "platform", platform)
    monkeypatch.setattr(module, "_load_native", lambda: pytest.fail("unsupported platform must not load"))
    result = module.sample_process(1234); unavailable(result, "platform_unavailable")
    assert result["platform"] == ("linux" if platform == "linux" else "other")


@pytest.mark.parametrize("kind", ["start", "pid", "ppid", "uid", "rusage_start"])
def test_changed_identity_clears_all_partial_facts(monkeypatch, kind):
    module, kernel = setup_kernel(monkeypatch)
    second = dict(kernel.bsd[1]); kernel.bsd[1] = second
    if kind == "start": second["usec"] += 1
    elif kind == "rusage_start": kernel.usage[1]["start"] += 1
    else: second[kind] += 1
    unavailable(module.sample_process(1234), "identity_changed")


@pytest.mark.parametrize("kind", ["total", "component"])
def test_cpu_counter_regression_is_unavailable(monkeypatch, kind):
    module, kernel = setup_kernel(monkeypatch)
    kernel.usage[0].update(user=100, system=100)
    kernel.usage[1].update(user=99, system=99 if kind == "total" else 200)
    unavailable(module.sample_process(1234), "cpu_not_monotonic")


@pytest.mark.parametrize("failure,code", [(errno.EPERM, "permission_denied"), (errno.EACCES, "permission_denied"), (errno.ESRCH, "process_unavailable"), (errno.EINVAL, "kernel_read_unavailable")])
def test_kernel_failures_use_only_fixed_codes(monkeypatch, failure, code):
    module, kernel = setup_kernel(monkeypatch); kernel.bsd_error = failure
    unavailable(module.sample_process(1234), code)
    module, kernel = setup_kernel(monkeypatch); kernel.usage_error = failure
    unavailable(module.sample_process(1234), code)


def test_short_layout_bad_timebase_exited_process_and_clock_fail_closed(monkeypatch):
    module, kernel = setup_kernel(monkeypatch); kernel.short = 135
    unavailable(module.sample_process(1234), "structure_unavailable")
    for scale in [(0, 1), (1, 0)]:
        module, kernel = setup_kernel(monkeypatch); kernel.timebase = scale
        unavailable(module.sample_process(1234), "timebase_unavailable")
    module, kernel = setup_kernel(monkeypatch); kernel.timebase_error = True
    unavailable(module.sample_process(1234), "timebase_unavailable")
    module, kernel = setup_kernel(monkeypatch); kernel.usage[1]["exit"] = 10
    unavailable(module.sample_process(1234), "process_unavailable")
    module, kernel = setup_kernel(monkeypatch); kernel.bsd[1] = {**kernel.bsd[1], "usec": 1000000}
    unavailable(module.sample_process(1234), "kernel_facts_invalid")
    module, kernel = setup_kernel(monkeypatch); values = iter([2, 1]); monkeypatch.setattr(module.time, "monotonic_ns", lambda: next(values))
    unavailable(module.sample_process(1234), "clock_unavailable")


def test_load_and_unexpected_errors_do_not_echo_original_messages(monkeypatch):
    module = load_module(monkeypatch)
    def failed(): raise OSError("PRIVATE_LIBRARY_PATH")
    monkeypatch.setattr(module, "_load_native", failed)
    unavailable(module.sample_process(1234), "libproc_unavailable")
    module, kernel = setup_kernel(monkeypatch)
    def broken(*_): raise RuntimeError("PRIVATE_KERNEL_MESSAGE")
    monkeypatch.setattr(kernel, "proc_pidinfo", broken)
    unavailable(module.sample_process(1234), "kernel_read_unavailable")
