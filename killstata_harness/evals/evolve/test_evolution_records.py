"""Immutable data only, using synthetic ROOTs and no old gate execution."""
from copy import deepcopy
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
from uuid import uuid4

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import gate


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def document(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


@pytest.fixture
def records(monkeypatch):
    file = HERE / "evolution_records.py"
    assert file.is_file(), "evolution_records module is missing"
    spec = importlib.util.spec_from_file_location("s12_candidate_records", file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    def forbidden(*args, **kwargs):
        raise AssertionError("old gate execution or holdout scanning is forbidden")
    for name in ("check", "apply", "leak_terms", "protected_hash"):
        monkeypatch.setattr(gate, name, forbidden)
    return module


@pytest.fixture
def sample(tmp_path):
    root = tmp_path / "ROOT"
    root.mkdir()
    def put(relative, raw):
        file = root / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(raw)
        return {"path": relative, "sha256": digest(raw)}
    def put_json(relative, value):
        return put(relative, document(value))
    finding = "read_repeat-11111111"
    report = {"schema": "weakness_report", "version": 2, "findings": [{"id": finding, "lever": "unknown", "proposalEligible": False, "evidenceLevel": "candidate"}]}
    report_pin = put_json("sources/report.json", report)
    evidence = put("sources/cause-reproduction.txt", b"synthetic independent cause reproduction\n")
    qualification = {"schema": "killstata_evolution_qualification", "version": 1, "reportSHA256": report_pin["sha256"], "findingId": finding, "classification": "skill_or_prompt", "basis": "independent_cause_reproduction", "evidence": evidence}
    qualification_pin = put_json("sources/qualification.json", qualification)
    governance = {"schema": "killstata_evolution_governance", "version": 1, "protectedPaths": list(gate.PROTECTED), "files": [{"path": "evals/oracles-v2/never-follow.json", "sha256": "a" * 64, "bytes": 17}]}
    governance_pin = put_json("sources/governance.json", governance)
    original = b"original research_spec research_deliver entrypoint save_result\n"
    put("config/base-instructions.md", original)
    exp, candidate = str(uuid4()), str(uuid4())
    start = {"schema": "killstata_evolution_start", "version": 1, "experimentId": exp, "report": report_pin, "findingId": finding, "qualification": qualification_pin, "baseProductDigest": "b" * 64, "governance": governance_pin,
             "targets": [{"path": "base-instructions.md", "expectedBaseHash": digest(original)}, {"path": "skills/new-skill/SKILL.md", "expectedBaseHash": None}],
             "proposalLimits": {"maxCandidates": 2, "maxTargetBytes": 16384, "maxTotalBytes": 262144, "maxRationaleBytes": 16384}}
    def draft(start_pin, ordinal=1, candidate_id=candidate, content=b"targeted synthetic improvement\n"):
        directory = "drafts/" + exp + "/" + candidate_id
        body = put(directory + "/base-instructions.md", content)
        rationale = put(directory + "/rationale.md", ("弱点：" + finding + "\n预期改善：synthetic fixed behavior\n").encode())
        return {"schema": "killstata_evolution_candidate_input", "version": 1, "candidateId": candidate_id, "candidateOrdinal": ordinal, "start": start_pin,
                "targets": [{"path": "base-instructions.md", "expectedBaseHash": digest(original), "newSHA256": body["sha256"]}], "rationaleSHA256": rationale["sha256"]}
    return {"root": root, "put": put, "put_json": put_json, "report": report, "qualification": qualification, "governance": governance, "start": start, "draft": draft, "original": original, "candidate": candidate}


def test_freeze_start_candidate_and_historical_reads_ignore_live_drift(records, sample):
    f, root = sample, sample["root"]
    start_pin = records.freeze_start(root, document(f["start"]))
    assert records.read_start(root, start_pin) == f["start"]
    candidate = f["draft"](start_pin)
    pin = records.freeze_candidate(root, document(candidate))
    frozen = records.read_candidate(root, pin)
    assert frozen["candidateOrdinal"] == 1 and frozen["start"] == start_pin
    assert records.read_candidate_content(root, pin, "base-instructions.md") == b"targeted synthetic improvement\n"
    rationale = records.read_candidate_content(root, pin, "rationale.md")
    f["put"]("drafts/" + f["start"]["experimentId"] + "/" + f["candidate"] + "/base-instructions.md", b"changed live draft\n")
    f["put"]("config/base-instructions.md", b"changed live base\n")
    f["put"]("sources/report.json", b"changed report bytes\n")
    f["put"]("sources/qualification.json", b"changed qualification bytes\n")
    f["put"]("sources/cause-reproduction.txt", b"changed evidence bytes\n")
    f["put"]("sources/governance.json", b"changed governance bytes\n")
    assert records.read_start(root, start_pin) == f["start"]
    assert records.read_candidate(root, pin) == frozen
    assert records.read_candidate_content(root, pin, "base-instructions.md") == b"targeted synthetic improvement\n"
    assert records.read_candidate_content(root, pin, "rationale.md") == rationale
    assert not (root / "evals/oracles-v2/never-follow.json").exists()
    assert "passed" not in frozen and "approval" not in frozen


@pytest.mark.parametrize("change", ["classification", "basis", "report", "finding", "extra"])
def test_qualification_chain_is_required_not_original_mine_eligibility(records, sample, change):
    f = sample
    q = deepcopy(f["qualification"])
    if change == "classification": q["classification"] = "unknown"
    if change == "basis": q["basis"] = "artifact_reproduction"
    if change == "report": q["reportSHA256"] = "f" * 64
    if change == "finding": q["findingId"] = "not-the-selected-finding"
    if change == "extra": q["approval"] = True
    raw = deepcopy(f["start"])
    raw["qualification"] = f["put_json"]("sources/qualification.json", q)
    with pytest.raises(records.EvolutionRecordError): records.freeze_start(f["root"], document(raw))


def test_unknown_finding_can_use_control_qualification_but_missing_or_duplicate_id_refuses(records, sample):
    f = sample
    for findings in ([], [f["report"]["findings"][0]] * 2):
        report = {**f["report"], "findings": findings}
        raw = deepcopy(f["start"])
        raw["experimentId"] = str(uuid4())
        raw["report"] = f["put_json"]("sources/other-report.json", report)
        q = {**f["qualification"], "reportSHA256": raw["report"]["sha256"]}
        raw["qualification"] = f["put_json"]("sources/other-qualification.json", q)
        with pytest.raises(records.EvolutionRecordError): records.freeze_start(f["root"], document(raw))


@pytest.mark.parametrize("source", ["report", "qualification", "evidence", "governance", "target"])
def test_candidate_rechecks_live_pins_and_targets_and_retains_failed_slot(records, sample, source):
    f, root = sample, sample["root"]
    start_pin = records.freeze_start(root, document(f["start"]))
    raw = f["draft"](start_pin)
    path = {"report": "sources/report.json", "qualification": "sources/qualification.json", "evidence": "sources/cause-reproduction.txt", "governance": "sources/governance.json", "target": "config/base-instructions.md"}[source]
    old = (root / path).read_bytes()
    f["put"](path, b"drifted source\n")
    with pytest.raises(records.EvolutionRecordError): records.freeze_candidate(root, document(raw))
    slot = root / ".evolution/candidates" / f["start"]["experimentId"] / "1"
    assert slot.is_dir() and not (slot / "manifest.json").exists()
    f["put"](path, old)
    with pytest.raises(records.EvolutionRecordError): records.freeze_candidate(root, document(raw))
    pin = records.freeze_candidate(root, document({**raw, "candidateOrdinal": 2}))
    assert records.read_candidate(root, pin)["candidateOrdinal"] == 2


def test_ordinal_bounds_duplicates_noop_and_new_skill_rules(records, sample):
    f, root = sample, sample["root"]
    start_pin = records.freeze_start(root, document(f["start"]))
    with pytest.raises(records.EvolutionRecordError): records.freeze_start(root, document(f["start"]))
    raw = f["draft"](start_pin, content=f["original"])
    with pytest.raises(records.EvolutionRecordError): records.freeze_candidate(root, document(raw))
    for ordinal in (0, True, 3):
        with pytest.raises(records.EvolutionRecordError): records.freeze_candidate(root, document({**raw, "candidateOrdinal": ordinal}))
    raw = f["draft"](start_pin, ordinal=2)
    pin = records.freeze_candidate(root, document(raw))
    before = (root / pin["path"]).read_bytes()
    with pytest.raises(records.EvolutionRecordError): records.freeze_candidate(root, document(raw))
    assert (root / pin["path"]).read_bytes() == before
    wrong = deepcopy(f["start"]); wrong["experimentId"] = str(uuid4()); wrong["targets"][0]["expectedBaseHash"] = None
    with pytest.raises(records.EvolutionRecordError): records.freeze_start(root, document(wrong))
    f["put"]("skills/new-skill/SKILL.md", b"already exists")
    wrong = deepcopy(f["start"]); wrong["experimentId"] = str(uuid4())
    with pytest.raises(records.EvolutionRecordError): records.freeze_start(root, document(wrong))


def test_closed_json_safe_counts_paths_and_candidate_self_approval_reject(records, sample):
    f, root = sample, sample["root"]
    for patch in ({"passed": True}, {"experimentId": "../escape"}, {"proposalLimits": {**f["start"]["proposalLimits"], "maxCandidates": True}}, {"proposalLimits": {**f["start"]["proposalLimits"], "maxTargetBytes": 16385}}):
        with pytest.raises(records.EvolutionRecordError): records.freeze_start(root, document({**f["start"], **patch}))
    raw = document(f["start"])
    with pytest.raises(records.EvolutionRecordError): records.freeze_start(root, raw.replace(b'"version":1', b'"version":1,"version":1', 1))
    with pytest.raises(records.EvolutionRecordError): records.freeze_start(root, raw.replace(b'"maxCandidates":2', b'"maxCandidates":NaN', 1))
    for pin in ({"path": "sources/report.json", "sha256": f["start"]["report"]["sha256"]}, {"path": ".evolution/starts/../secret/manifest.json", "sha256": "a" * 64}):
        with pytest.raises(records.EvolutionRecordError): records.read_start(root, pin)
    start_pin = records.freeze_start(root, document(f["start"]))
    candidate = f["draft"](start_pin)
    for patch in ({"passed": True}, {"approval": "SELF"}, {"start": f["start"]["report"]}, {"targets": [{**candidate["targets"][0], "path": "evals/score.py"}]}):
        with pytest.raises(records.EvolutionRecordError): records.freeze_candidate(root, document({**candidate, **patch}))


@pytest.mark.parametrize("fault", ["symlink", "hardlink", "extra", "utf8", "oversize"])
def test_draft_boundary_rejects_links_extra_and_bad_content(records, sample, fault):
    f, root = sample, sample["root"]
    start_pin = records.freeze_start(root, document(f["start"]))
    raw = f["draft"](start_pin)
    directory = root / "drafts" / f["start"]["experimentId"] / f["candidate"]
    target = directory / "base-instructions.md"
    if fault == "symlink": target.rename(directory / "saved.md"); target.symlink_to("saved.md")
    if fault == "hardlink": (directory / "alias.md").hardlink_to(target)
    if fault == "extra": (directory / "governance.json").write_bytes(b"private")
    if fault == "utf8": target.write_bytes(b"\xff"); raw["targets"][0]["newSHA256"] = digest(b"\xff")
    if fault == "oversize": target.write_bytes(b"x" * 16385); raw["targets"][0]["newSHA256"] = digest(target.read_bytes())
    with pytest.raises(records.EvolutionRecordError): records.freeze_candidate(root, document(raw))


def test_governance_is_closed_full_sha_declaration_without_following_protected_files(records, sample):
    f = sample
    for patch in ({"protectedPaths": list(reversed(gate.PROTECTED))}, {"files": [{"path": "skills/evil/SKILL.md", "sha256": "a" * 64, "bytes": 1}]}, {"files": [{"path": "evals/score.py", "sha256": "a" * 12, "bytes": 1}]}, {"files": [{"path": "evals/score.py", "sha256": "a" * 64, "bytes": True}]}):
        raw = deepcopy(f["start"]); raw["experimentId"] = str(uuid4()); raw["governance"] = f["put_json"]("sources/invalid-governance.json", {**f["governance"], **patch})
        with pytest.raises(records.EvolutionRecordError): records.freeze_start(f["root"], document(raw))
    assert not (f["root"] / "evals").exists()


def test_stored_blob_corruption_and_pin_drift_do_not_return_live_draft(records, sample):
    f, root = sample, sample["root"]
    start_pin = records.freeze_start(root, document(f["start"]))
    pin = records.freeze_candidate(root, document(f["draft"](start_pin)))
    frozen = records.read_candidate(root, pin)
    blob = root / Path(pin["path"]).parent / "objects" / frozen["targets"][0]["contentSHA256"]
    blob.chmod(0o600); blob.write_bytes(b"corrupt frozen content")
    with pytest.raises(records.EvolutionRecordError): records.read_candidate_content(root, pin, "base-instructions.md")
    with pytest.raises(records.EvolutionRecordError): records.read_candidate(root, {**pin, "sha256": "f" * 64})
    with pytest.raises(records.EvolutionRecordError): records.read_candidate(root, {**pin, "path": pin["path"].replace("/1/", "/01/")})


def test_actual_governance_record_composes_with_frozen_history(records, sample):
    from evolution_governance import GovernanceError, assert_governance, capture_governance

    f, root = sample, sample["root"]
    f["put"]("engine/python/panel_fe/synthetic.py", b"synthetic controlled method\n")
    control = capture_governance(root)
    start = {**f["start"], "governance": f["put_json"]("sources/governance.json", control)}
    start_pin = records.freeze_start(root, document(start))
    assert_governance(root, control)
    candidate_pin = records.freeze_candidate(root, document(f["draft"](start_pin)))
    f["put"]("engine/python/panel_fe/synthetic.py", b"changed controlled method\n")
    # Readable history is not a certificate that the current source may execute.
    assert records.read_candidate(root, candidate_pin)["start"] == start_pin
    with pytest.raises(GovernanceError, match="governance_changed"):
        assert_governance(root, control)


def test_history_survives_policy_upgrade_but_new_freeze_is_rejected(records, sample, monkeypatch):
    f, root = sample, sample["root"]
    start_pin = records.freeze_start(root, document(f["start"]))
    candidate_pin = records.freeze_candidate(root, document(f["draft"](start_pin)))
    monkeypatch.setattr(records, "PROTECTED", (*records.PROTECTED, "config/next-control.json"))
    assert records.read_start(root, start_pin) == f["start"]
    assert records.read_candidate(root, candidate_pin)["start"] == start_pin
    assert records.read_candidate_content(root, candidate_pin, "base-instructions.md") == b"targeted synthetic improvement\n"
    with pytest.raises(records.EvolutionRecordError):
        records.freeze_candidate(root, document(f["draft"](start_pin, ordinal=2)))
