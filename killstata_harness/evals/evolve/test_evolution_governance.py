"""Full governance evidence uses synthetic roots, never the repository holdout."""
from copy import deepcopy
import hashlib
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate
import evolution_governance as governance


def put(root, name, raw=b"synthetic governance\n"):
    file = root / name
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(raw)
    return file


def test_full_record_and_no_live_root_scan(tmp_path, monkeypatch):
    # A poisoned global makes accidentally using gate.ROOT observable.
    monkeypatch.setattr(gate, "ROOT", tmp_path / "unreadable-original-root")
    expected = {}
    for root in gate.PROTECTED:
        relative = root if Path(root).suffix else root + "/synthetic.txt"
        expected[relative] = put(tmp_path, relative).read_bytes()
    put(tmp_path, "unprotected/private.txt", b"PRIVATE_NOT_GOVERNANCE")
    value = governance.capture_governance(tmp_path)
    assert set(value) == {"schema", "version", "protectedPaths", "files"}
    assert value["schema"] == "killstata_evolution_governance" and value["version"] == 1
    assert value["protectedPaths"] == list(gate.PROTECTED)
    assert value["files"] == [{"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)} for name, raw in sorted(expected.items())]
    assert governance.capture_governance(tmp_path) == value
    governance.assert_governance(tmp_path, value)


@pytest.mark.parametrize("change", ["bytes", "added", "deleted"])
def test_each_tree_change_is_rejected(tmp_path, change):
    file = put(tmp_path, "evals/tasks/synthetic/case.json")
    before = governance.capture_governance(tmp_path)
    if change == "bytes":
        file.write_bytes(b"different control\n")
    elif change == "added":
        put(tmp_path, "evals/tasks/synthetic/new.json")
    else:
        file.rename(tmp_path / "removed-synthetic-case.json")
    with pytest.raises(governance.GovernanceError, match="governance_changed"):
        governance.assert_governance(tmp_path, before)


@pytest.mark.parametrize("change", ["extra", "version_bool", "bytes_bool", "bytes_float", "path"])
def test_bad_closed_records_are_rejected(tmp_path, change):
    put(tmp_path, "evals/score_v2.py", b"x")
    value = deepcopy(governance.capture_governance(tmp_path))
    if change == "extra": value["passed"] = True
    elif change == "version_bool": value["version"] = True
    elif change == "bytes_bool": value["files"][0]["bytes"] = True
    elif change == "bytes_float": value["files"][0]["bytes"] = 1.0
    else: value["files"][0]["path"] = "../private.txt"
    with pytest.raises(governance.GovernanceError, match="governance_invalid"):
        governance.assert_governance(tmp_path, value)


@pytest.mark.parametrize("kind", ["ancestor_link", "file_link", "hardlink"])
def test_link_cannot_read_outside_selected_tree(tmp_path, kind):
    source = put(tmp_path, "private/secret.py", b"PRIVATE_GOVERNANCE_CANARY")
    if kind == "ancestor_link":
        (tmp_path / "evals").symlink_to(source.parent, target_is_directory=True)
    else:
        target = tmp_path / "evals/score_v2.py"
        target.parent.mkdir()
        if kind == "file_link": target.symlink_to(source)
        else: target.hardlink_to(source)
    with pytest.raises(governance.GovernanceError, match="governance_invalid"):
        governance.capture_governance(tmp_path)


def test_source_replaced_during_read_is_rejected(tmp_path, monkeypatch):
    file = put(tmp_path, "evals/score_v2.py")
    original = governance._Reader.read
    changed = False

    def replacing(reader, relative, maximum, pin=None):
        nonlocal changed
        raw = original(reader, relative, maximum, pin)
        if not changed:
            changed = True
            file.rename(tmp_path / "original-score.py")
            put(tmp_path, "evals/score_v2.py", raw)
        return raw

    monkeypatch.setattr(governance._Reader, "read", replacing)
    with pytest.raises(governance.GovernanceError, match="governance_changed"):
        governance.capture_governance(tmp_path)


def test_file_count_limit_rejects_before_publishing_record(tmp_path, monkeypatch):
    put(tmp_path, "evals/tasks/synthetic/a.json")
    put(tmp_path, "evals/tasks/synthetic/b.json")
    monkeypatch.setattr(governance, "MAX_FILES", 1)
    with pytest.raises(governance.GovernanceError, match="governance_limit"):
        governance.capture_governance(tmp_path)


@pytest.mark.parametrize("bound", ["path", "record"])
def test_record_limits_match_the_frozen_store(tmp_path, monkeypatch, bound):
    if bound == "path":
        put(tmp_path, "evals/tasks/" + "/".join(["x" * 100] * 5) + "/case.json")
    else:
        put(tmp_path, "evals/score_v2.py")
        monkeypatch.setattr(governance, "MAX_RECORD_BYTES", 32, raising=False)
    with pytest.raises(governance.GovernanceError, match="governance_limit"):
        governance.capture_governance(tmp_path)


def test_active_method_runners_are_in_governance(tmp_path, monkeypatch):
    # runner_bridge.engine_python_root loads this tree in the production chain.
    monkeypatch.setattr(gate, "ROOT", tmp_path)
    file = put(tmp_path, "engine/python/panel_fe/synthetic.py")
    before = governance.capture_governance(tmp_path)
    legacy_before = gate.protected_hash()
    file.write_bytes(b"changed synthetic method\n")
    with pytest.raises(governance.GovernanceError, match="governance_changed"):
        governance.assert_governance(tmp_path, before)
    assert gate.protected_hash() != legacy_before
