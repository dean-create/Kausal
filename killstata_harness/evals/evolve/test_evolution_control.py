"""Current governance bridge uses synthetic roots and never executes a candidate."""
from copy import deepcopy
import importlib.util
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

import pytest

HERE = Path(__file__).resolve().parent
SOURCE = HERE
sys.path.insert(0, str(SOURCE))
import evolution_governance as governance
import evolution_records as records
import evolution_trials as trials
import gate
from test_evolution_records import document, sample
from test_evolution_trials import selection


def control():
    file = HERE / "evolution_control.py"
    assert file.is_file(), "current Trial bridge is missing"
    spec = importlib.util.spec_from_file_location("synthetic_evolution_control", file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def frozen(sample, monkeypatch):
    f = sample
    monkeypatch.setattr(gate, "ROOT", f["root"] / "forbidden-original-root")
    def forbidden(*args, **kwargs):
        raise AssertionError("legacy gate execution or live holdout scanning is forbidden")
    for name in ("check", "apply", "leak_terms", "protected_hash"):
        monkeypatch.setattr(gate, name, forbidden)
    f["put"]("evals/score_v2.py", b"synthetic scorer bytes\n")
    f["put"]("engine/python/synthetic.py", b"synthetic method bytes\n")
    f["start"]["governance"] = f["put_json"]("sources/governance.json", governance.capture_governance(f["root"]))
    raw = selection(f)
    pin = trials.freeze_trial(f["root"], document(raw))
    return f, raw, pin


def test_complete_trial_uses_frozen_governance_and_explicit_root(frozen, monkeypatch):
    module = control()
    f, raw, pin = frozen
    monkeypatch.chdir(f["root"])
    f["put"]("sources/governance.json", b"LIVE_PRIVATE_CANARY changed source\n")
    before = {p.relative_to(f["root"]).as_posix(): p.read_bytes() for p in f["root"].rglob("*") if p.is_file()}
    assert module.assert_trial_current(f["root"], pin) == raw
    assert {p.relative_to(f["root"]).as_posix(): p.read_bytes() for p in f["root"].rglob("*") if p.is_file()} == before
    assert not (f["root"] / "products").exists()


def test_live_governance_and_policy_changes_preserve_history_but_reject_current(frozen, monkeypatch):
    module = control()
    f, raw, pin = frozen
    file = f["root"] / "engine/python/synthetic.py"
    original = file.read_bytes()
    file.write_bytes(b"changed protected method\n")
    assert trials.read_trial(f["root"], pin) == raw
    with pytest.raises(records.EvolutionRecordError) as changed:
        module.assert_trial_current(f["root"], pin)
    assert changed.value.code == "governance_changed"
    file.write_bytes(original)
    monkeypatch.setattr(governance, "PROTECTED", (*governance.PROTECTED, "config/next-control.json"))
    assert trials.read_trial(f["root"], pin) == raw
    with pytest.raises(records.EvolutionRecordError) as policy:
        module.assert_trial_current(f["root"], pin)
    assert policy.value.code == "governance_invalid"


def test_frozen_governance_replacement_and_inflight_change_are_rejected(frozen, monkeypatch):
    module = control()
    f, raw, pin = frozen
    blob = f["root"] / Path(pin["path"]).parent / "objects" / raw["governance"]["sha256"]
    original = blob.read_bytes()
    blob.chmod(0o600)
    blob.write_bytes(b"PRIVATE_FROZEN_CANARY")
    blob.chmod(0o444)
    with pytest.raises(records.EvolutionRecordError):
        module.assert_trial_current(f["root"], pin)
    blob.chmod(0o600)
    blob.write_bytes(original)
    blob.chmod(0o444)
    live_assert = governance.assert_governance
    def replacing(root, value):
        live_assert(root, value)
        blob.rename(blob.with_name("original-frozen-governance"))
        blob.write_bytes(original)
        blob.chmod(0o444)
    monkeypatch.setattr(governance, "assert_governance", replacing)
    with pytest.raises(records.EvolutionRecordError) as changed:
        module.assert_trial_current(f["root"], pin)
    assert changed.value.code == "record_changed"


def test_candidate_self_reported_pass_never_grants_current_readiness(frozen):
    module = control()
    f, raw, _ = frozen
    start = records.freeze_start(f["root"], document(f["start"]))
    candidate = records.freeze_candidate(f["root"], document(f["draft"](start)))
    raw = deepcopy(raw)
    raw.update(kind="candidate_comparison", start=start, candidate=candidate,
               offlineCheck=f["put_json"]("sources/offline.json", {"passed": True}))
    raw["productBindings"] = [{"caseId": "public-task", "role": role,
                               "product": raw["baseProduct"] if role == "baseline" else {"directory": "products/candidate", "expectedDigest": "e" * 64},
                               "selection": {"kind": "static"}, "selectionSource": "operator_frozen", "retrieval": None} for role in ("baseline", "candidate")]
    raw["schedule"] = [{"caseId": "public-task", "rep": 1, "role": role} for role in ("baseline", "candidate")]
    raw["criteria"]["primaryContrast"] = {"baselineRole": "baseline", "treatmentRole": "candidate"}
    raw["trialId"] = str(uuid4())
    pin = trials.freeze_trial(f["root"], document(raw))
    assert trials.read_trial(f["root"], pin) == raw
    with pytest.raises(records.EvolutionRecordError) as rejected:
        module.assert_trial_current(f["root"], pin)
    assert rejected.value.code == "control_offline_unavailable"


def test_cli_is_isolated_bounded_closed_and_has_fixed_output(frozen):
    control()
    f, raw, pin = frozen
    f["put"]("evolution_records.py", b"raise RuntimeError('CWD_PRIVATE_CANARY')\n")
    def run(payload, args=None):
        return subprocess.run([sys.executable, "-I", "-B", str(HERE / "evolution_control.py"), *(args if args is not None else [str(f["root"])])],
                              input=payload, capture_output=True, cwd=f["root"], timeout=10)
    good = run(document(pin))
    assert good.returncode == 0 and good.stderr == b""
    assert good.stdout == records._canonical(raw)
    assert not list(f["root"].rglob("__pycache__"))
    bad_inputs = [document({**pin, "passed": True}), b'{"path":"secret","path":"x","sha256":"a"}',
                  b" " * (16 * 1024 + 1), document({"path": "../PRIVATE_PATH_CANARY", "sha256": "a" * 64}), b"[NaN]"]
    for payload in bad_inputs:
        bad = run(payload)
        assert bad.returncode != 0 and bad.stdout == b""
        assert bad.stderr.decode().strip() in {"record_invalid", "record_path", "control_input_limit", "control_invalid"}
        assert len(bad.stderr.splitlines()) == 1
    for args in ([], [str(f["root"]), "PRIVATE_ARGUMENT_CANARY"]):
        bad = run(document(pin), args)
        assert bad.returncode != 0 and bad.stdout == b"" and bad.stderr == b"control_arguments\n"
