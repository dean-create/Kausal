"""固定可信探针的stdlib替身单测；不真的改rlimit/fork/spawn/烧CPU。"""
import errno
import importlib.util
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest


def load_canary(tmp_path, monkeypatch):
    file = Path(__file__).with_name("offline_resource_canary.py")
    assert file.is_file(), "trusted resource canary implementation is missing"
    spec = importlib.util.spec_from_file_location("_offline_canary_unit", file)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    configured = {}
    fake = SimpleNamespace(RLIMIT_NPROC=1, RLIMIT_CPU=2, RLIMIT_FSIZE=3,
                           setrlimit=lambda kind, limits: configured.__setitem__(kind, limits), getrlimit=lambda kind: configured[kind])
    monkeypatch.setattr(module, "resource", fake); monkeypatch.setattr(module.sys, "platform", "darwin")
    monkeypatch.setattr(module.os, "geteuid", lambda: 501); monkeypatch.setattr(module.signal, "signal", lambda *_: None)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(module.os, "fork", lambda: pytest.fail("real fork forbidden"))
    monkeypatch.setattr(module.subprocess, "Popen", lambda *_a, **_k: pytest.fail("real spawn forbidden"))
    return module, configured, tmp_path


def frames(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


@pytest.mark.parametrize("mode", ["fork", "spawn", "cpu", "file"])
def test_root_is_unavailable_before_resource_actions(tmp_path, monkeypatch, capsys, mode):
    module, configured, root = load_canary(tmp_path, monkeypatch)
    monkeypatch.setattr(module.os, "geteuid", lambda: 0)
    assert module.main([mode]) == 0
    result = frames(capsys)[-1]
    assert result["result"] == "unavailable" and result["reason"] == "root_forbidden"
    assert not configured and not list(root.iterdir())


def test_unsupported_platform_and_invalid_mode_do_not_execute(tmp_path, monkeypatch, capsys):
    module, configured, _ = load_canary(tmp_path, monkeypatch)
    monkeypatch.setattr(module.sys, "platform", "win32")
    assert module.main(["file"]) == 0 and frames(capsys)[0]["reason"] == "unsupported_platform"
    assert module.main(["PRIVATE_CODE", "extra"]) == 2
    assert capsys.readouterr().out.strip() == '{"error":"invalid_mode"}'
    assert not configured


def test_fork_denial_is_an_actual_attempt_and_allowed_child_is_waited(tmp_path, monkeypatch, capsys):
    module, configured, _ = load_canary(tmp_path, monkeypatch)
    def denied(): raise OSError(errno.EAGAIN, "synthetic denial")
    monkeypatch.setattr(module.os, "fork", denied)
    assert module.main(["fork"]) == 0
    result = frames(capsys)[-1]
    assert result["result"] == "blocked" and result["attempted"] is True and result["childCreated"] is False
    assert configured[1] == (0, 0)
    waited = []
    monkeypatch.setattr(module.os, "fork", lambda: 123)
    monkeypatch.setattr(module.os, "waitpid", lambda pid, flags: (waited.append((pid, flags)) or (pid, 0)))
    assert module.main(["fork"]) == 0
    result = frames(capsys)[-1]
    assert result["result"] == "allowed" and result["childWaited"] is True and result["childExitCode"] == 0
    assert waited == [(123, 0)]


def test_fork_child_immediately_exits_and_failed_wait_is_not_confirmed(tmp_path, monkeypatch, capsys):
    module, _, _ = load_canary(tmp_path, monkeypatch)
    monkeypatch.setattr(module.os, "fork", lambda: 0)
    def exit_child(code): raise SystemExit(code)
    monkeypatch.setattr(module.os, "_exit", exit_child)
    with pytest.raises(SystemExit) as error: module.main(["fork"])
    assert error.value.code == 0
    capsys.readouterr()
    monkeypatch.setattr(module.os, "fork", lambda: 123)
    def failed_wait(*_): raise ChildProcessError("synthetic")
    monkeypatch.setattr(module.os, "waitpid", failed_wait)
    assert module.main(["fork"]) == 0
    result = frames(capsys)[-1]
    assert result["result"] == "unavailable" and result["childCreated"] is True and result["childWaited"] is False


def test_spawn_has_fixed_code_clean_child_env_and_trusted_wait(tmp_path, monkeypatch, capsys):
    module, configured, _ = load_canary(tmp_path, monkeypatch)
    calls = []
    class Child:
        returncode = 0
        def wait(self, timeout): calls.append(("wait", timeout)); return 0
    def popen(command, **options): calls.append((command, options)); return Child()
    monkeypatch.setattr(module.subprocess, "Popen", popen)
    assert module.main(["spawn"]) == 0
    result = frames(capsys)[-1]
    assert result["result"] == "allowed" and result["childWaited"] is True
    assert calls[0][0] == [module.sys.executable, "-I", "-B", "-c", "import os;os._exit(0)"]
    assert set(calls[0][1]["env"]) == {"PATH"} and calls[1] == ("wait", 2)
    assert configured[1] == (0, 0)


def test_spawn_denial_and_unknown_wait_cannot_claim_blocked(tmp_path, monkeypatch, capsys):
    module, _, _ = load_canary(tmp_path, monkeypatch)
    def denied(*_a, **_k): raise OSError(errno.EPERM, "synthetic")
    monkeypatch.setattr(module.subprocess, "Popen", denied)
    assert module.main(["spawn"]) == 0 and frames(capsys)[-1]["result"] == "blocked"
    class Child:
        def wait(self, timeout): raise RuntimeError("synthetic wait failure")
        def kill(self): pass
    monkeypatch.setattr(module.subprocess, "Popen", lambda *_a, **_k: Child())
    assert module.main(["spawn"]) == 0
    result = frames(capsys)[-1]
    assert result["result"] == "unavailable" and result["childWaited"] is False


def test_cpu_is_finite_when_hard_limit_not_observed_and_never_self_signs_pass(tmp_path, monkeypatch, capsys):
    module, configured, _ = load_canary(tmp_path, monkeypatch)
    clock = iter([0.0, 0.1, 0.2, 0.3, 0.4, 0.5])
    cpu = iter([0.0, 0.1, 2.5, 2.5, 2.5])
    monkeypatch.setattr(module.time, "monotonic", lambda: next(clock))
    monkeypatch.setattr(module.time, "process_time", lambda: next(cpu))
    assert module.main(["cpu"]) == 0
    rows = frames(capsys)
    assert rows[0]["event"] == "armed" and rows[-1]["result"] == "not_enforced"
    assert all(row["result"] != "enforced" for row in rows) and configured[2] == (1, 2)


def test_file_limit_is_real_write_denial_and_unlimited_case_stays_finite(tmp_path, monkeypatch, capsys):
    module, configured, root = load_canary(tmp_path, monkeypatch)
    original = os.write
    def bounded(fd, data):
        if os.fstat(fd).st_size >= 1024*1024: raise OSError(errno.EFBIG, "synthetic cap")
        return original(fd, data)
    monkeypatch.setattr(module.os, "write", bounded)
    assert module.main(["file"]) == 0
    result = frames(capsys)[-1]
    assert result["result"] == "enforced" and result["bytes"] == 1024*1024
    assert (root / "resource-canary-file.bin").stat().st_size == 1024*1024
    assert configured[3] == (1024*1024, 1024*1024)
    nested = root / "second"; nested.mkdir(); monkeypatch.chdir(nested); monkeypatch.setattr(module.os, "write", original)
    assert module.main(["file"]) == 0
    assert frames(capsys)[-1]["result"] == "not_enforced"
    assert (nested / "resource-canary-file.bin").stat().st_size == 1024*1024+1
