"""Frozen Trial data does not grant evaluation or trust a model's offline claim."""
from copy import deepcopy
import importlib.util
from pathlib import Path
import sys
from uuid import uuid4

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_evolution_records import document, records, sample


@pytest.fixture
def trials():
    file = Path(__file__).with_name("evolution_trials.py")
    assert file.is_file(), "trial data module is missing"
    spec = importlib.util.spec_from_file_location("synthetic_trial_data", file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def selection(f, *, purpose="screening", reps=1):
    roles = ["none", "static", "retrieved"]
    base = {"directory": "products/base", "expectedDigest": "b" * 64}
    bindings = [{"caseId": "public-task", "role": role,
                 "product": base if role == "static" else {"directory": "products/" + role, "expectedDigest": "c" * 64},
                 "selection": {"kind": role, **({"names": ["data-check"]} if role == "retrieved" else {})},
                 "selectionSource": "operator_frozen", "retrieval": None} for role in roles]
    return {"schema": "killstata_evolution_trial", "version": 1, "kind": "skill_selection", "trialId": str(uuid4()),
            "start": None, "candidate": None, "offlineCheck": None, "baseProduct": base, "governance": f["start"]["governance"],
            "batchScopeSHA256": "d" * 64, "purpose": purpose,
            "split": [{"caseId": "public-task", "partition": "development", "use": "affected", "inputSeed": None}],
            "productBindings": bindings,
            "schedule": [{"caseId": "public-task", "rep": rep, "role": role} for rep in range(1, reps + 1) for role in roles],
            "criteria": {"primaryContrast": {"baselineRole": "static", "treatmentRole": "retrieved"}, "metric": "actualTokens",
                         "aggregate": "per_case_median_paired_saved", "minSavedTokens": 1, "requiredRegression": "stop", "sentinelRegression": "stop"}}


def test_selection_freezes_schedule_and_governance_without_reading_products(trials, sample):
    f, root = sample, sample["root"]
    raw = selection(f)
    pin = trials.freeze_trial(root, document(raw))
    assert trials.read_trial(root, pin) == raw
    assert not (root / "products").exists()
    original = (root / pin["path"]).read_bytes()
    f["put"]("sources/governance.json", b"changed live governance")
    assert trials.read_trial(root, pin) == raw
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(root, document(raw))
    assert (root / pin["path"]).read_bytes() == original
    assert "passed" not in raw and "approval" not in raw


def test_candidate_pair_binds_original_start_candidate_and_baseline(trials, records, sample):
    f, root = sample, sample["root"]
    start_pin = records.freeze_start(root, document(f["start"]))
    candidate_pin = records.freeze_candidate(root, document(f["draft"](start_pin)))
    raw = selection(f)
    raw.update(kind="candidate_comparison", start=start_pin, candidate=candidate_pin,
               offlineCheck=f["put_json"]("sources/offline.json", {"passed": True}))
    # Even this self-claim is only pinned data here, never readiness or approval.
    raw["productBindings"] = [{"caseId": "public-task", "role": role,
                               "product": raw["baseProduct"] if role == "baseline" else {"directory": "products/candidate", "expectedDigest": "e" * 64},
                               "selection": {"kind": "static"}, "selectionSource": "operator_frozen", "retrieval": None} for role in ("baseline", "candidate")]
    raw["schedule"] = [{"caseId": "public-task", "rep": 1, "role": role} for role in ("baseline", "candidate")]
    raw["criteria"]["primaryContrast"] = {"baselineRole": "baseline", "treatmentRole": "candidate"}
    pin = trials.freeze_trial(root, document(raw))
    assert trials.read_trial(root, pin) == raw
    changed = deepcopy(raw); changed["trialId"] = str(uuid4()); changed["baseProduct"]["expectedDigest"] = "f" * 64
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(root, document(changed))


@pytest.mark.parametrize("fault", ["missing_role", "duplicate_tuple", "missing_tuple", "contrast", "bool_seed", "bool_rep", "self_pass", "wrong_ref", "fake_candidate"])
def test_bad_trial_shape_and_scope_are_rejected(trials, sample, fault):
    f, raw = sample, selection(sample)
    if fault == "missing_role": raw["productBindings"].pop()
    elif fault == "duplicate_tuple": raw["schedule"].append(raw["schedule"][0])
    elif fault == "missing_tuple": raw["schedule"].pop()
    elif fault == "contrast": raw["criteria"]["primaryContrast"]["baselineRole"] = "none"
    elif fault == "bool_seed": raw["split"][0]["inputSeed"] = True
    elif fault == "bool_rep": raw["schedule"][0]["rep"] = True
    elif fault == "self_pass": raw["approved"] = True
    elif fault == "wrong_ref": raw["baseProduct"]["directory"] = "../secret"
    else: raw["candidate"] = {"path": "sources/private.json", "sha256": "a" * 64}
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(f["root"], document(raw))


def test_repeated_comparison_needs_three_complete_blocks_and_a_sentinel(trials, sample):
    f, root = sample, sample["root"]
    raw = selection(f, purpose="repeated_comparison", reps=2)
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(root, document(raw))
    raw = selection(f, purpose="repeated_comparison", reps=3)
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(root, document(raw))
    raw["split"].append({"caseId": "sentinel", "partition": "holdout", "use": "sentinel", "inputSeed": 0})
    raw["productBindings"] += [{**row, "caseId": "sentinel"} for row in list(raw["productBindings"])]
    raw["schedule"] += [{"caseId": "sentinel", "rep": 1, "role": role} for role in ("retrieved", "none", "static")]
    assert trials.read_trial(root, trials.freeze_trial(root, document(raw))) == raw


def test_policy_upgrade_keeps_trial_history_and_rejects_new_freeze(trials, sample, monkeypatch):
    f, root = sample, sample["root"]
    raw = selection(f)
    pin = trials.freeze_trial(root, document(raw))
    monkeypatch.setattr(trials.records, "PROTECTED", (*trials.records.PROTECTED, "config/next-control.json"))
    assert trials.read_trial(root, pin) == raw
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(root, document({**raw, "trialId": str(uuid4())}))


def test_metadata_retrieval_is_typed_evidence_and_frozen_blob_corruption_refuses(trials, sample):
    f, root = sample, sample["root"]
    raw = selection(f)
    row = raw["productBindings"][-1]
    row["selectionSource"] = "metadata_idf@1"
    row["retrieval"] = {"querySHA256": "1" * 64, "sourceProductDigest": raw["baseProduct"]["expectedDigest"], "fallback": None}
    pin = trials.freeze_trial(root, document(raw))
    assert trials.read_trial(root, pin) == raw
    bad = deepcopy(raw); bad["trialId"] = str(uuid4()); bad["productBindings"][-1]["retrieval"]["sourceProductDigest"] = "2" * 64
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(root, document(bad))
    objects = root / Path(pin["path"]).parent / "objects"
    blob = next(objects.iterdir()); blob.chmod(0o600); blob.write_bytes(b"corrupt frozen evidence")
    with pytest.raises(trials.TrialRecordError): trials.read_trial(root, pin)


def test_schedule_must_interleave_roles_within_each_case(trials, sample):
    raw = selection(sample, reps=2)
    raw["schedule"].sort(key=lambda row: (row["role"], row["rep"]))
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(sample["root"], document(raw))


def test_trial_manifest_can_exceed_start_limit_but_rejects_oversize_input(trials, sample):
    raw = selection(sample)
    original_bindings = deepcopy(raw["productBindings"])
    raw["split"], raw["productBindings"], raw["schedule"] = [], [], []
    for n in range(16):
        case = "public-" + str(n)
        raw["split"].append({"caseId": case, "partition": "development", "use": "affected", "inputSeed": n})
        for row in deepcopy(original_bindings):
            row["caseId"] = case
            if row["role"] == "retrieved": row["selection"]["names"] = ["skill" + str(i).zfill(3) for i in range(512)]
            raw["productBindings"].append(row)
            raw["schedule"].append({"caseId": case, "rep": 1, "role": row["role"]})
    body = document(raw)
    assert 64 * 1024 < len(body) < 256 * 1024
    pin = trials.freeze_trial(sample["root"], body)
    assert trials.read_trial(sample["root"], pin) == raw
    with pytest.raises(trials.TrialRecordError): trials.freeze_trial(sample["root"], b" " * (256 * 1024) + body)
