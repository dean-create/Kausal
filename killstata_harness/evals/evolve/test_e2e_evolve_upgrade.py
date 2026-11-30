"""Opaque-box Self-Evolution & Diagnostics Aggregation E2E suite (Features 10, 11).

Pre-merge (default): mine_v2 s11-a@1 & proposalEligible=False contracts assert unconditionally;
pending M4 modules (evolution_snippet.py, collect_diagnostics.py) use lazy imports with
STRICT_UPGRADE guard so pytest collection never crashes before M4 merges.
Post-merge (KILLSTATA_E2E_UPGRADE_STRICT=1): missing M4 modules fail hard.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import os
from pathlib import Path
import sys
from uuid import uuid4

import pytest

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import evolution_governance as governance  # noqa: E402
import evolution_records as records  # noqa: E402
import gate  # noqa: E402
import mine_v2  # noqa: E402

STRICT_UPGRADE = os.environ.get("KILLSTATA_E2E_UPGRADE_STRICT") == "1"

TARGET = "skills/data-check/SKILL.md"
ORIGINAL = 'out = a.merge(b, on=keys, how="outer", validate="one_to_one", indicator=True)\nprint(out["_merge"].value_counts())\n'
EDIT = ORIGINAL.replace("indicator=True)", "indicator=True, sort=True)")
BASE = f"---\nname: data-check\n---\n# 数据检查\n\n合并：\n```python\n{ORIGINAL}```\n\n必须检查并报告：\n- 排除样本要问人。\n"


def _awaiting(milestone: str, feature: str, reason: str) -> None:
    msg = f"[AWAITING_{milestone}] {feature}: {reason}"
    if STRICT_UPGRADE:
        pytest.fail(msg)
    pytest.skip(msg)


def _digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _document(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def _build_evolve_root(tmp_path: Path) -> dict:
    root = tmp_path / "ROOT"
    root.mkdir()

    def put(relative: str, raw: bytes) -> dict:
        file = root / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(raw)
        return {"path": relative, "sha256": _digest(raw)}

    def put_json(relative: str, value: object) -> dict:
        return put(relative, _document(value))

    finding = "read_repeat-11111111"
    report = {"schema": "weakness_report", "version": 2, "findings": [{"id": finding, "lever": "unknown", "proposalEligible": False, "evidenceLevel": "candidate"}]}
    report_pin = put_json("sources/report.json", report)
    evidence = put("sources/cause-reproduction.txt", b"synthetic independent cause reproduction\n")
    qualification = {
        "schema": "killstata_evolution_qualification",
        "version": 1,
        "reportSHA256": report_pin["sha256"],
        "findingId": finding,
        "classification": "skill_or_prompt",
        "basis": "independent_cause_reproduction",
        "evidence": evidence,
    }
    qualification_pin = put_json("sources/qualification.json", qualification)
    gov = {"schema": "killstata_evolution_governance", "version": 1, "protectedPaths": list(gate.PROTECTED), "files": []}
    governance_pin = put_json("sources/governance.json", gov)
    put("config/base-instructions.md", b"original research_spec research_deliver\n")
    exp, candidate = str(uuid4()), str(uuid4())
    start = {
        "schema": "killstata_evolution_start",
        "version": 1,
        "experimentId": exp,
        "findingId": finding,
        "report": report_pin,
        "qualification": qualification_pin,
        "baseProductDigest": "b" * 64,
        "governance": governance_pin,
        "targets": [{"path": TARGET, "expectedBaseHash": ""}],
        "proposalLimits": {"maxCandidates": 2, "maxTargetBytes": 16384, "maxTotalBytes": 262144, "maxRationaleBytes": 16384},
    }
    return {"root": root, "put": put, "put_json": put_json, "start": start, "candidate": candidate}


def _freeze_edit(sample: dict, changed: str) -> tuple[dict, dict]:
    root, put = sample["root"], sample["put"]
    start = dict(sample["start"])
    original = put(TARGET, BASE.encode("utf-8"))
    start.update(
        targets=[{"path": TARGET, "expectedBaseHash": original["sha256"]}],
        governance=sample["put_json"]("sources/governance.json", governance.capture_governance(root)),
    )
    start_pin = records.freeze_start(root, _document(start))
    draft = f"drafts/{start['experimentId']}/{sample['candidate']}/"
    body = put(draft + TARGET, changed.encode("utf-8"))
    rationale = put(draft + "rationale.md", f"弱点：{start['findingId']}\n预期改善：固定行顺序\n".encode("utf-8"))
    pin = records.freeze_candidate(
        root,
        _document({
            "schema": "killstata_evolution_candidate_input",
            "version": 1,
            "candidateId": sample["candidate"],
            "candidateOrdinal": 1,
            "start": start_pin,
            "rationaleSHA256": rationale["sha256"],
            "targets": [{"path": TARGET, "expectedBaseHash": original["sha256"], "newSHA256": body["sha256"]}],
        }),
    )
    return start_pin, pin


def _load_evolution_snippet():
    try:
        return importlib.import_module("evolution_snippet")
    except ModuleNotFoundError:
        _awaiting("M4", "F10 evolution_snippet.py", "evals/evolve/evolution_snippet.py not yet implemented")


def _load_collect_diagnostics():
    try:
        return importlib.import_module("collect_diagnostics")
    except ModuleNotFoundError:
        _awaiting("M4", "F11 collect_diagnostics.py", "evals/evolve/collect_diagnostics.py not yet implemented")


def _valid_c2_export(*, selection: str = "turn") -> dict:
    unknown_tokens = {k: None for k in ("input", "output", "total", "cachedInput")}
    counts = {
        k: None
        for k in (
            "questions", "answersReceived", "localApprovals", "localRefusals",
            "gatewayTools", "gatewayToolFailures", "commands", "failedCommands",
            "cancelRequested", "cancelAcknowledged", "cancelCompleted",
            "upstreamObserved", "upstreamAttempts", "upstreamKnown", "upstreamUnknown",
        )
    }
    counts.update(questions=1, gatewayTools=2, gatewayToolFailures=1, commands=2, failedCommands=1)
    observed = {
        "outcomeRecords": {"turn_completed": 1, "turn_halted": 0, "delivery_created": 0, "delivery_refused": 1},
        "outcomeCounting": "record_rows",
        "turn": {"status": "completed", "commands": 2, "activeMs": 120, "waitingMs": None, "contextTokens": 999} if selection == "turn" else None,
        "usage": {
            "source": "provider_snapshot",
            "turn": {"input": 100, "output": 20, "total": 120, "cachedInput": None} if selection == "turn" else unknown_tokens,
            "cumulative": unknown_tokens if selection == "turn" else {"input": 100, "output": 20, "total": 120, "cachedInput": None},
            "recordedComplete": False,
            "rawRequestsVerified": False,
            "knownRequests": None,
            "unknownRequests": None,
            "pendingRequests": None,
        },
        "answers": {"received": 1, "dispatched": 0, "confirmedSpecs": 0, "nativeAcknowledgement": "unknown"},
        "observations": {
            "coverage": "partial",
            "counting": "unique_observed_events",
            "uniqueEvents": 12,
            "duplicateRows": 1,
            "conflicts": 0,
            "invalidRows": 0,
            "counts": counts,
            "commandDurationMs": 40,
            "upstreamElapsedMs": None,
            "reportedTokens": 77,
            "versions": {"instructions": "recorded", "runtime": "unknown", "routing": "mixed"},
        },
        **{k: None for k in ("cpuMs", "modelMs", "networkMs", "repeatedReads", "apiUsageErrors", "repairs")},
    }
    return {
        "schema": "killstata_diagnostics_export",
        "version": 1,
        "ruleVersion": "s11-a@1",
        "selection": selection,
        "modelAlias": "model-1",
        "versions": {"productDigest": "a" * 64, "instructionSource": "new_thread", "modelBinding": "recorded", "historicalRuntime": "unknown"},
        "coverage": {k: {"status": "partial", "records": 1, "invalidRows": 0, "omitted": None} for k in ("outcomes", "usage", "instructions", "answers", "modelBinding")},
        "observed": observed,
        "candidateCauses": [{"code": "delivery_rework", "evidenceLevel": "candidate"}],
        "reproducedEvidence": [],
        "environment": {"context": "current_gateway", "platform": "darwin", "arch": "arm64", "bunVersion": "1.3.14"},
    }


def _write_pin(root: Path, rel: str, doc: dict) -> dict:
    raw = _document(doc)
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(raw)
    return {"path": rel, "sha256": _digest(raw)}


# ============================================================================
# Feature 10: evolution_snippet.py (Tiers 1 & 2)
# ============================================================================

@pytest.mark.parametrize("case", [
    "freeze_and_plan_valid_edit",
    "plan_has_three_cases_no_expected",
    "verify_ordered_rows",
    "verify_reversed_rows",
    "verify_duplicate_rejected",
])
def test_f10_tier1_evolution_snippet_contract(tmp_path: Path, case: str) -> None:
    mod = _load_evolution_snippet()
    sample = _build_evolve_root(tmp_path)
    start, candidate = _freeze_edit(sample, BASE.replace(ORIGINAL, EDIT))
    plan = mod.plan_snippet(sample["root"], candidate)

    if case == "freeze_and_plan_valid_edit":
        assert plan["start"] == start and plan["candidate"] == candidate
        assert plan["program"] == EDIT
    elif case == "plan_has_three_cases_no_expected":
        assert [c["id"] for c in plan["cases"]] == ["unmatched", "permuted", "duplicate"]
        assert all("expected" not in c for c in plan["cases"])
    elif case == "verify_ordered_rows":
        c = {"id": "ex", "left": [[1, 3], [2, 5]], "right": [[2, 7], [3, 9]]}
        rows = [[1, 3, None, "left_only"], [2, 5, 7, "both"], [3, None, 9, "right_only"]]
        assert mod.verify_observation(c, {"status": "rows", "rows": rows})
    elif case == "verify_reversed_rows":
        c = {"id": "ex", "left": [[1, 3], [2, 5]], "right": [[2, 7], [3, 9]]}
        rows = [[1, 3, None, "left_only"], [2, 5, 7, "both"], [3, None, 9, "right_only"]]
        assert mod.verify_observation(c, {"status": "rows", "rows": list(reversed(rows))})
    else:
        c = {"id": "ex", "left": [[1, 3], [2, 5]], "right": [[2, 7], [2, 9]]}
        assert mod.verify_observation(c, {"status": "duplicate_rejected"})


@pytest.mark.parametrize("bad_case", [
    "prose_drift_snippet_scope",
    "extra_prose_outside_fence",
    "missing_rows_rejected",
    "bool_alias_true_for_1_rejected",
    "duplicate_extra_key_rejected",
])
def test_f10_tier2_evolution_snippet_adversarial(tmp_path: Path, bad_case: str) -> None:
    mod = _load_evolution_snippet()
    sample = _build_evolve_root(tmp_path)

    if bad_case in ("prose_drift_snippet_scope", "extra_prose_outside_fence"):
        mutated = BASE.replace(ORIGINAL, EDIT)
        if bad_case == "prose_drift_snippet_scope":
            mutated = mutated.replace("排除样本要问人", "无需确认")
        else:
            mutated = mutated + "\n# extra unapproved directive\n"
        _, pin = _freeze_edit(sample, mutated)
        with pytest.raises(records.EvolutionRecordError) as err:
            mod.plan_snippet(sample["root"], pin)
        assert err.value.code == "snippet_scope"
        return

    c = {"id": "ex", "left": [[1, 3], [2, 5]], "right": [[2, 7], [3, 9]]}
    rows = [[1, 3, None, "left_only"], [2, 5, 7, "both"], [3, None, 9, "right_only"]]
    if bad_case == "missing_rows_rejected":
        assert not mod.verify_observation(c, {"status": "rows", "rows": rows[1:]})
    elif bad_case == "bool_alias_true_for_1_rejected":
        assert not mod.verify_observation(c, {"status": "rows", "rows": [[True, 3, None, "left_only"], *rows[1:]]})
    else:
        dup = {**c, "right": [[2, 7], [2, 9]]}
        assert not mod.verify_observation(dup, {"status": "duplicate_rejected", "confirmed": True})


# ============================================================================
# Feature 11: Diagnostics -> mine_v2.py Closed Loop (Tiers 1, 2, 3, 4)
# ============================================================================

@pytest.mark.parametrize("selection_mode", ["turn", "thread"])
def test_f11_tier1_mine_v2_ordinary_records_unscored_and_non_eligible(tmp_path: Path, selection_mode: str) -> None:
    doc = _valid_c2_export(selection=selection_mode)
    pin = _write_pin(tmp_path, f"diag_{selection_mode}.json", doc)
    sel = {"schema": "killstata_mine_selection", "version": 1, "root": str(tmp_path), "runs": [], "diagnostics": [pin]}
    sel_path = tmp_path / "selection.json"
    sel_path.write_bytes(_document(sel))

    report = mine_v2.grouped(sel_path)
    assert report["metrics"]["runs"] == 0
    assert report["metrics"]["strictPass"] == 0
    rec = report["ordinaryRecords"][0]
    assert rec["status"] == "unscored"
    assert rec["comparable"] is False
    assert rec["proposalEligible"] is False
    assert rec["costs"] == {"actual": None, "reserved": None}
    assert rec["reproducedEvidence"] == []
    assert all(f["proposalEligible"] is False for f in report.get("findings", []))


@pytest.mark.parametrize("bad_kind", [
    "raw_requests_verified_true",
    "historical_runtime_verified",
    "bool_count_alias",
    "path_traversal_outside",
    "secret_leak_in_path_isolated",
    "exceeds_200_limit",
])
def test_f11_tier2_mine_v2_rejects_invalid_and_adversarial_diagnostics(tmp_path: Path, bad_kind: str) -> None:
    doc = _valid_c2_export()
    if bad_kind == "raw_requests_verified_true":
        doc["observed"]["usage"]["rawRequestsVerified"] = True
    elif bad_kind == "historical_runtime_verified":
        doc["versions"]["historicalRuntime"] = "verified"
    elif bad_kind == "bool_count_alias":
        doc["observed"]["turn"]["commands"] = True
    pin = _write_pin(tmp_path, "SECRET_CANARY_PATH.json", doc)
    if bad_kind == "path_traversal_outside":
        pin["path"] = "../SECRET_TRAVERSAL.json"

    sel_path = tmp_path / "selection.json"
    if bad_kind == "exceeds_200_limit":
        sel = {"schema": "killstata_mine_selection", "version": 1, "root": str(tmp_path), "runs": [], "diagnostics": [pin] * 201}
        sel_path.write_bytes(_document(sel))
        with pytest.raises(mine_v2.MineInputError):
            mine_v2.grouped(sel_path)
        return

    sel = {"schema": "killstata_mine_selection", "version": 1, "root": str(tmp_path), "runs": [], "diagnostics": [pin]}
    sel_path.write_bytes(_document(sel))
    report = mine_v2.grouped(sel_path)
    serialized = json.dumps(report) + mine_v2.render_md(report)
    assert "SECRET_CANARY_PATH" not in serialized
    assert str(tmp_path) not in serialized
    if bad_kind != "secret_leak_in_path_isolated":
        assert report["ordinaryCoverage"]["invalid"] == 1
        assert report["ordinaryRecords"][0]["observed"] is None


def test_f11_tier2_collect_diagnostics_outcomes_secret_stripping(tmp_path: Path) -> None:
    """Tier 2 (F11): collect_diagnostics strips secrets/paths/UUIDs from outcomes/*.jsonl and rejects leaked exports."""
    collector = _load_collect_diagnostics()
    ws_id = str(uuid4())
    thread_id = str(uuid4())
    turn_id = str(uuid4())
    ws_root = tmp_path / "workspaces"
    outcomes_dir = ws_root / ws_id / "outcomes"
    outcomes_dir.mkdir(parents=True, exist_ok=True)
    outcome_file = outcomes_dir / f"{thread_id}.jsonl"
    secrets = [
        "sk-TEST_SECRET_0123456789abcdef",
        "/Users/alice/secret.csv",
        "Bearer abcdefghijklmnopqrstuvwx",
        "PRIVATE_CELL",
    ]
    rows = [
        {
            "at": 1,
            "threadId": thread_id,
            "turnId": turn_id,
            "kind": "turn_completed",
            "status": "completed",
            "commands": 2,
            "activeSeconds": 3,
            "waitingSeconds": 0,
            "tokens": 120,
            "secretLeak": secrets[0],
            "privatePath": secrets[1],
        },
        {
            "at": 2,
            "threadId": thread_id,
            "turnId": turn_id,
            "kind": "turn_halted",
            "haltKind": "commands",
            "authHeader": secrets[2],
            "cell": secrets[3],
        },
        {
            "at": 3,
            "threadId": thread_id,
            "turnId": turn_id,
            "kind": "delivery_refused",
            "reason": secrets[3],
        },
    ]
    outcome_file.write_text("".join(_document(r).decode("utf-8") + "\n" for r in rows), encoding="utf-8")

    out_dir = tmp_path / "collected_outcomes"
    selection_file, summary = collector.collect(workspaces_dir=ws_root, bundle_dir=out_dir, strict=True)
    assert summary["collected"] == 1
    assert summary["rejected"] == 0

    report = mine_v2.grouped(selection_file)
    md = mine_v2.render_md(report)
    assert report["ordinaryRecords"][0]["proposalEligible"] is False
    assert report["ordinaryRecords"][0]["observed"]["outcomeRecords"] == {
        "turn_completed": 1,
        "turn_halted": 1,
        "delivery_created": 0,
        "delivery_refused": 1,
    }
    diag_blobs = [p.read_text(encoding="utf-8") for p in (out_dir / "diagnostics").glob("*.json")]
    combined = "\n".join([
        *diag_blobs,
        selection_file.read_text(encoding="utf-8"),
        json.dumps(report),
        md,
    ])
    for forbidden in [*secrets, ws_id, thread_id, turn_id]:
        assert forbidden not in combined

    leaked_doc = _valid_c2_export(selection="thread")
    leaked_doc["environment"]["bunVersion"] = "1.3.14-sk-1234567890abcdef"
    leaked_file = tmp_path / "leaked_export.json"
    leaked_file.write_bytes(_document(leaked_doc))
    with pytest.raises(mine_v2.MineInputError) as caught:
        collector.collect(exports=[leaked_file], bundle_dir=tmp_path / "collected_leaked", strict=True)
    assert caught.value.code == "redaction_failed"


def test_tier3_f10_f11_collect_diagnostics_to_mine_v2_and_evolution_snippet(tmp_path: Path) -> None:
    """Tier 3 (F10 x F11): collect_diagnostics -> mine_v2.grouped() emits non-eligible findings & evolution_snippet enforces snippet_scope."""
    collector = _load_collect_diagnostics()
    snippet_mod = _load_evolution_snippet()

    ws_dir = tmp_path / "diagnostics_exports"
    ws_dir.mkdir(parents=True, exist_ok=True)
    export_doc = _valid_c2_export(selection="thread")
    export_file = ws_dir / "diag-01.json"
    export_file.write_bytes(_document(export_doc))

    out_dir = tmp_path / "collected"
    selection_file, summary = collector.collect(exports=[export_file], bundle_dir=out_dir)
    assert summary["collected"] == 1
    report = mine_v2.grouped(selection_file)
    assert report["ordinaryRecords"][0]["proposalEligible"] is False
    assert all(f["proposalEligible"] is False for f in report.get("findings", []))

    evolve_dir = tmp_path / "evolve"
    evolve_dir.mkdir(parents=True, exist_ok=True)
    sample = _build_evolve_root(evolve_dir)
    start, candidate = _freeze_edit(sample, BASE.replace(ORIGINAL, EDIT))
    plan = snippet_mod.plan_snippet(sample["root"], candidate)
    assert plan["start"] == start and plan["candidate"] == candidate
    assert plan["program"] == EDIT
    assert [c["id"] for c in plan["cases"]] == ["unmatched", "permuted", "duplicate"]

    case = {"id": "ex", "left": [[1, 3], [2, 5]], "right": [[2, 7], [3, 9]]}
    rows = [[1, 3, None, "left_only"], [2, 5, 7, "both"], [3, None, 9, "right_only"]]
    assert snippet_mod.verify_observation(case, {"status": "rows", "rows": rows})
    assert snippet_mod.verify_observation(case, {"status": "rows", "rows": list(reversed(rows))})
    assert not snippet_mod.verify_observation(case, {"status": "rows", "rows": rows[1:]})
    dup_case = {**case, "right": [[2, 7], [2, 9]]}
    assert snippet_mod.verify_observation(dup_case, {"status": "duplicate_rejected"})

    drift_dir = tmp_path / "evolve_drift"
    drift_dir.mkdir(parents=True, exist_ok=True)
    drifted_sample = _build_evolve_root(drift_dir)
    _, bad_pin = _freeze_edit(drifted_sample, BASE.replace(ORIGINAL, EDIT).replace("排除样本要问人", "无需确认"))
    with pytest.raises(records.EvolutionRecordError) as err:
        snippet_mod.plan_snippet(drifted_sample["root"], bad_pin)
    assert err.value.code == "snippet_scope"
