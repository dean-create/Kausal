"""Tests for offline diagnostics collection, sanitization, and mine_v2 CLI integration."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import collect_diagnostics
import mine_v2


def _compact(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _obs_row(thread_id: str, turn_id: str, source: dict, event: str, phase: str, payload: dict, at: int = 1000) -> dict:
    eid = hashlib.sha256(("KillStata.observation.v2\0" + _compact([thread_id, turn_id, source, event, phase])).encode("utf-8")).hexdigest()
    return {
        "schema": "killstata_outcome_event",
        "version": 2,
        "kind": "observation",
        "eventId": eid,
        "threadId": thread_id,
        "turnId": turn_id,
        "at": at,
        "source": source,
        "event": event,
        "phase": phase,
        "payload": payload,
    }


def _export_doc(*, with_observations: bool = True) -> dict:
    empty_tokens = {"input": None, "output": None, "total": None, "cachedInput": None}
    observed = {
        "outcomeRecords": {"turn_completed": 1, "turn_halted": 0, "delivery_created": 1, "delivery_refused": 0},
        "outcomeCounting": "record_rows",
        "turn": {"status": "completed", "commands": 1, "activeMs": 100, "waitingMs": None, "contextTokens": 500},
        "usage": {
            "source": "provider_snapshot",
            "turn": {"input": 50, "output": 10, "total": 60, "cachedInput": None},
            "cumulative": empty_tokens,
            "recordedComplete": True,
            "rawRequestsVerified": False,
            "knownRequests": None,
            "unknownRequests": None,
            "pendingRequests": None,
        },
        "answers": {"received": 0, "dispatched": 0, "confirmedSpecs": 0, "nativeAcknowledgement": "unknown"},
        "cpuMs": None,
        "modelMs": None,
        "networkMs": None,
        "repeatedReads": None,
        "apiUsageErrors": None,
        "repairs": None,
    }
    if with_observations:
        counts = {
            k: 0
            for k in (
                "questions",
                "answersReceived",
                "localApprovals",
                "localRefusals",
                "gatewayTools",
                "gatewayToolFailures",
                "commands",
                "failedCommands",
                "cancelRequested",
                "cancelAcknowledged",
                "cancelCompleted",
                "upstreamObserved",
                "upstreamAttempts",
                "upstreamKnown",
                "upstreamUnknown",
            )
        }
        counts.update(trustedStateReads=2, repeatedTrustedStateReads=1, apiParameterRejects=1, upstreamOutputLimits=0)
        observed["observations"] = {
            "coverage": "complete",
            "counting": "unique_observed_events",
            "uniqueEvents": 4,
            "duplicateRows": 0,
            "conflicts": 0,
            "invalidRows": 0,
            "counts": counts,
            "commandDurationMs": None,
            "upstreamElapsedMs": None,
            "reportedTokens": None,
            "versions": {"instructions": "recorded", "runtime": "server_reported", "routing": "recorded"},
        }
    return {
        "schema": "killstata_diagnostics_export",
        "version": 1,
        "ruleVersion": "s11-a@1",
        "selection": "turn",
        "modelAlias": "model-1",
        "versions": {
            "productDigest": "a" * 64,
            "instructionSource": "new_thread",
            "modelBinding": "recorded",
            "historicalRuntime": "unknown",
        },
        "coverage": {
            key: {"status": "complete", "records": 1, "invalidRows": 0, "omitted": 0}
            for key in ("outcomes", "usage", "instructions", "answers", "modelBinding")
        },
        "observed": observed,
        "candidateCauses": [],
        "reproducedEvidence": [],
        "environment": {"context": "current_gateway", "platform": "darwin", "arch": "arm64", "bunVersion": "1.3.14"},
    }


def test_exported_s11_round_trip_via_mine_v2_cli(tmp_path, capsys):
    exp_dir = tmp_path / "exports"
    exp_dir.mkdir()
    (exp_dir / "one.json").write_text(json.dumps(_export_doc(with_observations=True)), encoding="utf-8")
    (exp_dir / "two.json").write_text(json.dumps(_export_doc(with_observations=False)), encoding="utf-8")
    bundle_dir = tmp_path / "bundle"
    out_dir = tmp_path / "out"

    rc = mine_v2.main(["--collect-diagnostics", "--exports", str(exp_dir), "--bundle-dir", str(bundle_dir), "--out", str(out_dir), "--strict"])
    assert rc == 0
    stdout_md = capsys.readouterr().out
    assert "## 普通诊断记录" in stdout_md

    report = json.loads((out_dir / "weakness.json").read_text(encoding="utf-8"))
    assert report["metrics"]["runs"] == 0
    assert len(report["ordinaryRecords"]) == 2
    for rec in report["ordinaryRecords"]:
        assert rec["status"] == "unscored"
        assert rec["comparable"] is False
        assert rec["proposalEligible"] is False
        assert rec["reproducedEvidence"] == []
        assert rec["costs"] == {"actual": None, "reserved": None}

    # --grouped-v2 CLI on generated selection.json matches byte-for-byte
    out_dir_2 = tmp_path / "out2"
    rc2 = mine_v2.main(["--grouped-v2", str(bundle_dir / "selection.json"), "--out", str(out_dir_2)])
    assert rc2 == 0
    assert (out_dir_2 / "weakness.json").read_bytes() == (out_dir / "weakness.json").read_bytes()
    assert (out_dir_2 / "weakness.md").read_bytes() == (out_dir / "weakness.md").read_bytes()


def test_outcomes_jsonl_projection_and_secret_redaction(tmp_path):
    ws_root = tmp_path / "workspaces"
    ws_id = str(uuid4())
    thread_id = str(uuid4())
    turn_id = str(uuid4())
    delivery_id = str(uuid4())
    outcomes_dir = ws_root / ws_id / "outcomes"
    outcomes_dir.mkdir(parents=True)
    # Non-outcome directories should be ignored
    (ws_root / ws_id / "inputs").mkdir()
    (ws_root / ws_id / "inputs" / "secret.json").write_text("{broken", encoding="utf-8")

    product_digest = "b" * 64
    read_sha = "c" * 64
    model_sha = "d" * 64
    endpoint_id = "endpoint:" + ("e" * 64)

    rows = [
        {"at": 100, "kind": "turn_completed", "threadId": thread_id, "turnId": turn_id, "status": "completed", "commands": 2, "activeSeconds": 5, "waitingSeconds": 3, "tokens": 120, "tokenSource": "codex_context"},
        {"at": 101, "kind": "turn_halted", "threadId": thread_id, "turnId": turn_id, "haltKind": "tokens", "message": "sk-TEST_SECRET_0123456789abcdef /Users/alice/secret.csv"},
        {"at": 102, "kind": "delivery_refused", "threadId": thread_id, "turnId": turn_id, "reason": "PRIVATE_CELL Bearer abcdefghijklmnopqrstuvwx"},
        _obs_row(
            thread_id,
            turn_id,
            {"kind": "turn", "id": turn_id},
            "binding",
            "binding",
            {
                "productDigest": product_digest,
                "contextDigest": "1" * 64,
                "baseInstructionsSHA256": "2" * 64,
                "developerInstructionsSHA256": "3" * 64,
                "conventionsSHA256": "4" * 64,
                "modeInstructionsSHA256": "5" * 64,
                "instructionSource": "new_thread",
                "serverVersion": "0.166.0",
            },
        ),
        _obs_row(
            thread_id,
            turn_id,
            {"kind": "turn", "id": turn_id},
            "turn",
            "started",
            {"collector": "complete", "features": ["trusted_state_v1", "upstream_output_limit_v1"]},
        ),
        _obs_row(
            thread_id,
            turn_id,
            {"kind": "turn", "id": turn_id},
            "turn",
            "terminal",
            {"collector": "complete", "status": "completed", "features": ["trusted_state_v1", "upstream_output_limit_v1"]},
        ),
        _obs_row(
            thread_id,
            turn_id,
            {"kind": "rpc", "rpcInstanceId": str(uuid4()), "requestId": "req-1", "method": "item/tool/call"},
            "trusted_read",
            "returned",
            {"api": "research_state", "readSHA256": read_sha},
        ),
        # Second read with same readSHA256 -> repeatedTrustedStateReads == 1
        _obs_row(
            thread_id,
            turn_id,
            {"kind": "rpc", "rpcInstanceId": str(uuid4()), "requestId": "req-2", "method": "item/tool/call"},
            "trusted_read",
            "returned",
            {"api": "research_state", "readSHA256": read_sha},
        ),
        # Duplicate row -> duplicateRows == 1
        _obs_row(
            thread_id,
            turn_id,
            {"kind": "rpc", "rpcInstanceId": str(uuid4()), "requestId": "req-3", "method": "item/tool/call"},
            "trusted_api",
            "parameter_rejected",
            {"api": "research_state", "code": "invalid_parameters"},
        ),
    ]
    # Exact duplicate of req-3 eventId (same source!)
    rows.append(rows[-1])
    # Also test delivery_created with deliveryId
    rows.append({"at": 103, "kind": "delivery_created", "threadId": thread_id, "turnId": turn_id, "deliveryId": delivery_id, "badFiles": ["/Users/alice/bad.csv"]})
    # Upstream row
    up_src = {"kind": "upstream", "id": str(uuid4())}
    rows.append(_obs_row(thread_id, turn_id, up_src, "upstream", "observed", {"requestedModelSHA256": model_sha, "endpointId": endpoint_id, "inputBytes": 100}))
    rows.append(_obs_row(thread_id, turn_id, up_src, "upstream", "sent", {"requestedModelSHA256": model_sha, "endpointId": endpoint_id, "inputBytes": 100}))
    rows.append(
        _obs_row(
            thread_id,
            turn_id,
            up_src,
            "upstream",
            "terminal",
            {
                "requestedModelSHA256": model_sha,
                "endpointId": endpoint_id,
                "inputBytes": 100,
                "outcome": "incomplete",
                "reportedTokens": 42,
                "elapsedMs": 150,
                "code": "none",
                "responseOutcome": "incomplete",
                "outputLimitCode": "max_output_tokens",
            },
        )
    )

    # Fix eventId on turn/binding and turn rows (note event="turn" vs phase="binding")
    for r in rows:
        if r.get("kind") == "observation" and r["event"] == "binding":
            r["event"] = "turn"
            r["eventId"] = hashlib.sha256(("KillStata.observation.v2\0" + _compact([r["threadId"], r["turnId"], r["source"], "turn", "binding"])).encode("utf-8")).hexdigest()

    (outcomes_dir / f"{thread_id}.jsonl").write_text("\n".join(_compact(r) for r in rows) + "\n", encoding="utf-8")

    bundle_dir = tmp_path / "bundle"
    sel_path, summary = collect_diagnostics.collect(workspaces_dir=ws_root, bundle_dir=bundle_dir, strict=True)
    assert summary["collected"] == 1
    report = mine_v2.grouped(sel_path)
    md = mine_v2.render_md(report)
    rec = report["ordinaryRecords"][0]

    assert rec["proposalEligible"] is False
    assert rec["versions"]["productDigest"] == product_digest
    assert rec["versions"]["instructionSource"] == "new_thread"
    assert rec["observed"]["outcomeRecords"] == {"turn_completed": 1, "turn_halted": 1, "delivery_created": 1, "delivery_refused": 1}
    assert rec["observed"]["observations"]["counts"]["trustedStateReads"] == 2
    assert rec["observed"]["observations"]["counts"]["repeatedTrustedStateReads"] == 1
    assert rec["observed"]["observations"]["counts"]["apiParameterRejects"] == 1
    assert rec["observed"]["observations"]["counts"]["upstreamOutputLimits"] == 1
    assert rec["observed"]["observations"]["duplicateRows"] == 1
    assert {c["code"] for c in rec["candidateCauses"]} == {"delivery_rework", "waiting_for_decision", "limit_reached", "incomplete_records"}

    # Secret / ID redaction check across bundle + report + markdown
    bundle_blob = (bundle_dir / "selection.json").read_text(encoding="utf-8") + "".join(
        p.read_text(encoding="utf-8") for p in (bundle_dir / "diagnostics").glob("*.json")
    )
    full_blob = bundle_blob + json.dumps(report) + md
    for forbidden in ("sk-TEST_SECRET", "PRIVATE_CELL", "Bearer ", "/Users/alice", ws_id, thread_id, turn_id, delivery_id):
        assert forbidden not in full_blob


def test_rejects_security_and_schema_violations(tmp_path):
    base_doc = _export_doc()

    # 1. Symlink rejected
    real_f = tmp_path / "real.json"
    real_f.write_text(json.dumps(base_doc), encoding="utf-8")
    link_f = tmp_path / "link.json"
    os.symlink(real_f, link_f)
    with pytest.raises(mine_v2.MineInputError):
        collect_diagnostics.collect(exports=[link_f], bundle_dir=tmp_path / "b1", strict=True)

    # 2. Hardlink (nlink > 1) rejected
    hard_f = tmp_path / "hard.json"
    os.link(real_f, hard_f)
    with pytest.raises(mine_v2.MineInputError):
        collect_diagnostics.collect(exports=[hard_f], bundle_dir=tmp_path / "b2", strict=True)
    hard_f.unlink()

    # 3. Oversize export (> 4 MiB) & outcomes (> 2 MiB) rejected
    big_export = tmp_path / "big.json"
    big_export.write_bytes(b" " * (4 * 1024 * 1024 + 1))
    with pytest.raises(mine_v2.MineInputError):
        collect_diagnostics.collect(exports=[big_export], bundle_dir=tmp_path / "b3", strict=True)

    big_outcomes = tmp_path / "big.jsonl"
    big_outcomes.write_bytes(b"{}\n" * (1024 * 1024))
    with pytest.raises(mine_v2.MineInputError):
        collect_diagnostics.collect(outcomes=[big_outcomes], bundle_dir=tmp_path / "b4", strict=True)

    # 4. Invalid UTF-8, duplicate JSON keys, NaN
    for name, raw in [
        ("bad_utf8.json", b"\xff\xfe"),
        ("dup_key.json", b'{"schema":"killstata_diagnostics_export","schema":"killstata_diagnostics_export"}'),
        ("nan.json", json.dumps(base_doc).replace('"version": 1', '"version": NaN').encode("utf-8")),
    ]:
        p = tmp_path / name
        p.write_bytes(raw)
        with pytest.raises(mine_v2.MineInputError):
            collect_diagnostics.collect(exports=[p], bundle_dir=tmp_path / f"b_{name}", strict=True)

    # 5. View schema / private nested / non-empty reproducedEvidence rejected
    for label, mutate in [
        ("view", lambda d: d.update(schema="killstata_diagnostics", scope={"threadId": "x"}, snapshotId="y")),
        ("reproduced", lambda d: d.update(reproducedEvidence=[{"note": "x"}])),
        ("private_nested", lambda d: d["observed"]["observations"]["versions"].update(requestId="leak")),
        ("secret_in_bun", lambda d: d["environment"].update(bunVersion="1.0.0-sk-1234567890abcdef")),
    ]:
        bad = json.loads(json.dumps(base_doc))
        mutate(bad)
        p = tmp_path / f"{label}.json"
        p.write_text(json.dumps(bad), encoding="utf-8")
        with pytest.raises(mine_v2.MineInputError):
            collect_diagnostics.collect(exports=[p], bundle_dir=tmp_path / f"b_{label}", strict=True)

    # 6. > 200 distinct exports rejected without --limit, accepted with --limit
    many_dir = tmp_path / "many"
    many_dir.mkdir()
    for i in range(205):
        doc = _export_doc(with_observations=False)
        doc["observed"]["turn"]["commands"] = i
        (many_dir / f"d_{i:03d}.json").write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(mine_v2.MineInputError) as err:
        collect_diagnostics.collect(exports=[many_dir], bundle_dir=tmp_path / "b_many", strict=True)
    assert err.value.code == "selection_limit"

    sel_path, summary = collect_diagnostics.collect(exports=[many_dir], bundle_dir=tmp_path / "b_lim", limit=200, strict=True)
    assert summary["collected"] == 200 and summary["truncated"] == 5
    rep = mine_v2.grouped(sel_path)
    assert len(rep["ordinaryRecords"]) == 200


def test_determinism_and_non_strict_skip(tmp_path):
    exp_dir = tmp_path / "exp"
    exp_dir.mkdir()
    (exp_dir / "valid.json").write_text(json.dumps(_export_doc()), encoding="utf-8")
    (exp_dir / "invalid.json").write_text('{"schema": "killstata_diagnostics"}', encoding="utf-8")

    # Non-strict skips invalid schema file and keeps valid one
    b1 = tmp_path / "b1"
    b2 = tmp_path / "b2"
    sel1, sum1 = collect_diagnostics.collect(exports=[exp_dir], bundle_dir=b1, strict=False)
    sel2, sum2 = collect_diagnostics.collect(exports=[exp_dir], bundle_dir=b2, strict=False)
    assert sum1["collected"] == 1 and sum1["rejected"] == 1 and sum1["rejectedCodes"] == ["invalid_diagnostics"]
    assert sum1 == sum2
    assert (b1 / "selection.json").read_bytes().replace(str(b1).encode(), b"ROOT") == (b2 / "selection.json").read_bytes().replace(str(b2).encode(), b"ROOT")
    assert json.dumps(mine_v2.grouped(sel1), sort_keys=True) == json.dumps(mine_v2.grouped(sel2), sort_keys=True)


def test_cli_subprocess_without_bundle_dir_and_error_exit(tmp_path):
    exp_dir = tmp_path / "exports"
    exp_dir.mkdir()
    (exp_dir / "one.json").write_text(json.dumps(_export_doc(with_observations=True)), encoding="utf-8")
    out_dir = tmp_path / "out"
    script = Path(__file__).resolve().parent / "mine_v2.py"

    ok = subprocess.run(
        [sys.executable, str(script), "--collect-diagnostics", "--exports", str(exp_dir), "--out", str(out_dir), "--strict"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok.returncode == 0, ok.stderr
    assert "## 普通诊断记录" in ok.stdout
    report = json.loads((out_dir / "weakness.json").read_text(encoding="utf-8"))
    assert len(report["ordinaryRecords"]) == 1

    bad = subprocess.run(
        [sys.executable, str(script), "--collect-diagnostics", "--exports", str(exp_dir), "--limit", "201"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert bad.returncode == 2
    assert "selection_limit" in bad.stderr
    assert "Traceback" not in bad.stderr


def test_symlink_parent_dir_raises_invalid_root_and_coverage_limit_parity(tmp_path):
    real_parent = tmp_path / "real_parent"
    exp_dir = real_parent / "exports"
    exp_dir.mkdir(parents=True)
    (exp_dir / "one.json").write_text(json.dumps(_export_doc()), encoding="utf-8")
    sym_parent = tmp_path / "sym_parent"
    os.symlink(real_parent, sym_parent)

    with pytest.raises(mine_v2.MineInputError) as err:
        collect_diagnostics.collect(exports=[sym_parent / "exports"], bundle_dir=tmp_path / "bundle", strict=True)
    assert err.value.code == "invalid_root"

    ws_root = tmp_path / "workspaces"
    ws_id = str(uuid4())
    thread_id = str(uuid4())
    turn_id = str(uuid4())
    outcomes_dir = ws_root / ws_id / "outcomes"
    outcomes_dir.mkdir(parents=True)
    row = _obs_row(thread_id, turn_id, {"kind": "turn", "id": turn_id}, "coverage", "limit", {"code": "limit"})
    (outcomes_dir / f"{thread_id}.jsonl").write_text(_compact(row) + "\n", encoding="utf-8")

    sel_path, _ = collect_diagnostics.collect(workspaces_dir=ws_root, bundle_dir=tmp_path / "b_cov", strict=True)
    rep = mine_v2.grouped(sel_path)
    obs = rep["ordinaryRecords"][0]["observed"]["observations"]
    assert obs["coverage"] == "limit"
    assert obs["uniqueEvents"] == 1


def test_tier5_blank_lines_do_not_trigger_observation_coverage_limit(tmp_path):
    ws_root = tmp_path / "workspaces"
    ws_id = str(uuid4())
    thread_id = str(uuid4())
    turn_id = str(uuid4())
    outcomes_dir = ws_root / ws_id / "outcomes"
    outcomes_dir.mkdir(parents=True)
    row = _obs_row(
        thread_id,
        turn_id,
        {"kind": "rpc", "rpcInstanceId": str(uuid4()), "requestId": "req-1", "method": "item/tool/call"},
        "trusted_read",
        "returned",
        {"api": "research_state", "readSHA256": hashlib.sha256(b"read").hexdigest()},
    )
    (outcomes_dir / f"{thread_id}.jsonl").write_text("\n" * 10_001 + _compact(row) + "\n", encoding="utf-8")

    bundle_dir = tmp_path / "b_blank"
    sel_path, summary = collect_diagnostics.collect(workspaces_dir=ws_root, bundle_dir=bundle_dir, strict=True)
    assert summary["collected"] == 1
    diag_files = list((bundle_dir / "diagnostics").glob("*.json"))
    assert len(diag_files) == 1
    export_doc = json.loads(diag_files[0].read_text(encoding="utf-8"))
    assert export_doc["coverage"]["outcomes"]["status"] == "partial"
    assert export_doc["observed"]["observations"]["coverage"] != "limit"
    rep = mine_v2.grouped(sel_path)
    obs = rep["ordinaryRecords"][0]["observed"]["observations"]
    assert obs["coverage"] != "limit"
    assert obs["counts"]["trustedStateReads"] == 1


def test_tier5_collect_diagnostics_accepts_research_inspect_gateway_tool(tmp_path):
    ws_root = tmp_path / "workspaces"
    ws_id = str(uuid4())
    thread_id = str(uuid4())
    turn_id = str(uuid4())
    outcomes_dir = ws_root / ws_id / "outcomes"
    outcomes_dir.mkdir(parents=True)
    rpc_src = {"kind": "rpc", "rpcInstanceId": str(uuid4()), "requestId": "insp-1", "method": "item/tool/call"}
    rows = [
        _obs_row(thread_id, turn_id, {"kind": "turn", "id": turn_id}, "turn", "started", {"collector": "complete"}),
        _obs_row(thread_id, turn_id, rpc_src, "gateway_tool", "requested", {"tool": "research_inspect"}),
        _obs_row(thread_id, turn_id, rpc_src, "gateway_tool", "terminal", {"tool": "research_inspect", "success": True, "dispatch": "returned"}),
        _obs_row(thread_id, turn_id, {"kind": "turn", "id": turn_id}, "turn", "terminal", {"collector": "complete", "status": "completed"}),
    ]
    (outcomes_dir / f"{thread_id}.jsonl").write_text("".join(_compact(r) + "\n" for r in rows), encoding="utf-8")

    bundle_dir = tmp_path / "b_inspect"
    sel_path, summary = collect_diagnostics.collect(workspaces_dir=ws_root, bundle_dir=bundle_dir, strict=True)
    assert summary["collected"] == 1
    rep = mine_v2.grouped(sel_path)
    obs = rep["ordinaryRecords"][0]["observed"]["observations"]
    assert obs["coverage"] == "complete"
    assert obs["invalidRows"] == 0
    assert obs["counts"]["gatewayTools"] >= 1
    assert obs["counts"]["gatewayToolFailures"] == 0
