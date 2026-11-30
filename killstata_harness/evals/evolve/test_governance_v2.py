"""Governance fingerprints cover current evaluation sources; synthetic roots only."""
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gate


@pytest.mark.parametrize("relative", [
    "evals/score_v2.py",
    "evals/oracles-v2/synthetic.json",
    "evals/score-selftest/test_synthetic.py",
    "evals/tasks/synthetic/case.json",
])
def test_current_governance_change_invalidates_fingerprint(tmp_path, monkeypatch, relative):
    monkeypatch.setattr(gate, "ROOT", tmp_path)
    file = tmp_path / relative
    file.parent.mkdir(parents=True)
    file.write_text("synthetic control before\n", encoding="utf-8")
    before = gate.protected_hash()
    file.write_text("synthetic control after\n", encoding="utf-8")
    after = gate.protected_hash()
    assert after["version"] != before["version"]
