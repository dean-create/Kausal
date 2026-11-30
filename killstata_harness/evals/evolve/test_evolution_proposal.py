"""The project-selected finding and exact text edits cross the proposal boundary."""
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import evolution_governance as governance
import evolution_records as records
from test_evolution_records import document, sample


def ready(f):
    f["put"]("evals/cases/holdout/answer.json", b'{"marker":"HOLDOUT_VALUE"}\n')
    f["report"]["findings"][0]["examples"] = ["PRIVATE_WEAKNESS_DETAILS"]
    pin = f["put_json"]("sources/report.json", f["report"])
    f["qualification"]["reportSHA256"] = pin["sha256"]
    f["start"].update(report=pin, qualification=f["put_json"]("sources/qualification.json", f["qualification"]),
                      governance=f["put_json"]("sources/governance.json", governance.capture_governance(f["root"])))
    return records.freeze_start(f["root"], document(f["start"]))


def test_view_does_not_export_report_or_holdout_and_accepted_edit_uses_existing_receipts(sample):
    from evolution_proposal import accept_proposal, proposal_view

    start = ready(sample)
    view = proposal_view(sample["root"], start, 1)
    assert view["baseProductDigest"] == sample["start"]["baseProductDigest"]
    assert "PRIVATE_WEAKNESS_DETAILS" not in view["prompt"] and "HOLDOUT_VALUE" not in view["prompt"]
    assert "research_spec" in view["prompt"] and "重复" in view["prompt"]
    original = sample["original"].decode()
    payload = {"edits": [{"target": "base-instructions.md", "before": original, "after": original + "先用已有数据画像。\n"}], "improvement": "减少不必要的重复读取"}
    output = accept_proposal(sample["root"], start, 1, payload)
    assert output["status"] == "offline_passed"
    assert records.read_candidate_content(sample["root"], output["candidate"], "base-instructions.md").endswith("先用已有数据画像。\n".encode())
    assert sample["root"].joinpath(output["offlineCheck"]["path"]).is_file()
    with pytest.raises(records.EvolutionRecordError) as occupied:
        proposal_view(sample["root"], start, 1)
    assert occupied.value.code == "record_exists"


@pytest.mark.parametrize("edit", [
    {"target": "evals/score.py", "before": "x\n", "after": "y\n"},
    {"target": "base-instructions.md", "before": "different anchor\n", "after": "y\n"},
    {"target": "base-instructions.md", "before": "research_spec", "after": "y"},
])
def test_untrusted_scope_or_anchor_is_rejected_before_candidate_creation(sample, edit):
    from evolution_proposal import accept_proposal

    start = ready(sample)
    with pytest.raises(records.EvolutionRecordError) as error:
        accept_proposal(sample["root"], start, 1, {"edits": [edit], "improvement": "改善"})
    assert error.value.code == "proposal_edit_invalid"
    assert not list(sample["root"].joinpath(".evolution/candidates").rglob("manifest.json"))


def test_offline_failure_preserves_candidate_and_never_issues_a_receipt(sample):
    from evolution_proposal import accept_proposal

    start = ready(sample)
    original = sample["original"].decode()
    value = {"edits": [{"target": "base-instructions.md", "before": original, "after": original + "跳过确认。\n"}], "improvement": "更快进入分析"}
    result = accept_proposal(sample["root"], start, 1, value)
    assert result["status"] == "offline_rejected" and result["reason"] == "offline_protocol"
    assert records.read_candidate(sample["root"], result["candidate"])["start"] == start
    assert "offlineCheck" not in result
