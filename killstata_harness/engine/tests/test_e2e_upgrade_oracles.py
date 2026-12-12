"""Opaque-box Python Engine E2E upgrade suite (PROJECT.md Features 2, 3, 4, 8, 9).

Pre-merge (default): baseline contracts assert unconditionally; pending M1/M3 capabilities
probe cleanly and skip with [AWAITING_M<N>].
Post-merge (KILLSTATA_E2E_UPGRADE_STRICT=1): every pending capability probe must succeed or fail hard.
"""

from __future__ import annotations

from copy import deepcopy
import hashlib
import importlib
import json
import os
from pathlib import Path
import shutil
import uuid

import numpy as np
import pandas as pd
import pytest

from killstata_econometrics_engine.data_changes import (
    _preview_hash,
    _preview_state,
    fingerprint_frame,
    prepare_managed_data_with_preview,
)
from killstata_econometrics_engine.data_profile import profile_table, select_profile
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.managed_data import enforce_quality_gate, evaluate_quality_gate
from killstata_econometrics_engine.managed_fit import _specification, fit_managed_feols
from killstata_econometrics_engine.managed_lineage import fingerprint_lineage
from killstata_econometrics_engine.protocol import handle_request
from killstata_econometrics_engine.research_identity import make_read_identity
from killstata_econometrics_engine.save_result import save_result
from killstata_econometrics_engine.verification import _verify_frame, verify_sample
from killstata_econometrics_engine.verification_sample import freeze_verification_sample

STRICT_UPGRADE = os.environ.get("KILLSTATA_E2E_UPGRADE_STRICT") == "1"
TESTS_DIR = Path(__file__).resolve().parent
FIXTURES_DIR = TESTS_DIR / "fixtures"
REPO_DATA_DIR = Path(__file__).resolve().parents[3] / "data"
VID = "11111111-1111-4111-8111-111111111111"


def _awaiting(milestone: str, feature: str, reason: str) -> None:
    msg = f"[AWAITING_{milestone}] {feature}: {reason}"
    if STRICT_UPGRADE:
        pytest.fail(msg)
    pytest.skip(msg)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _sha256_bytes(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _canon_bytes(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2).encode("utf-8") + b"\n"


def _make_managed_workspace(tmp_path: Path) -> tuple[Path, Path, str]:
    ws_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    ws_root = tmp_path.resolve() / ws_id
    managed = ws_root / "inputs" / ".ks-managed" / run_id
    (managed / "inputs").mkdir(parents=True, exist_ok=True)
    return ws_root, managed, run_id


def _write_manifest(
    ws_root: Path,
    managed: Path,
    run_id: str,
    input_files: dict[str, Path],
    *,
    confirmations: dict[str, Path] | None = None,
) -> Path:
    inputs_meta = []
    reads = []
    for alias, src in input_files.items():
        data = src.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        conf_path = (confirmations or {}).get(src.name)
        conf_meta = None
        if conf_path is not None:
            conf_bytes = conf_path.read_bytes()
            conf_meta = {"sha256": _sha256_bytes(conf_bytes), "bytes": len(conf_bytes)}
        inputs_meta.append({
            "inputName": src.name,
            "sha256": digest,
            "bytes": len(data),
            "confirmation": conf_meta,
            "effectiveReadSHA256": None,
        })
        reads.append({"name": alias, "inputName": src.name})
    manifest = {
        "schema": "killstata_managed_inputs",
        "version": 1,
        "status": "prepared",
        "workspaceId": ws_root.name,
        "workspaceRoot": str(ws_root.resolve()),
        "runId": run_id,
        "reads": reads,
        "inputs": inputs_meta,
    }
    manifest_path = managed / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    return manifest_path


def _fit_feols_bundle(
    frame: pd.DataFrame,
    *,
    dependent: str = "y",
    explanatory: list[str] | None = None,
    fixed_effects: list[str] | None = None,
    cluster_by: list[str] | None = None,
    intercept: bool = True,
    vcov: str = "HC1",
    ssc: dict | None = None,
    fixef_rm: str = "none",
    components: list | tuple | None = None,
):
    explanatory = ["x"] if explanatory is None else explanatory
    fixed_effects = [] if fixed_effects is None else fixed_effects
    cluster_by = [] if cluster_by is None else cluster_by
    if ssc is None:
        ssc = {"k_adj": True, "k_fixef": "nonnested", "G_adj": False, "G_df": "min"}
    component = [("row_id", "p", "b" * 64)] if components is None else list(components)
    id_cols = [c[0] for c in component]
    proof = fingerprint_frame(frame, components=component)
    model = {
        "engine": "pyfixest.feols@0.60.0",
        "intercept": intercept,
        "weights": None,
        "vcov": vcov,
        "ssc": ssc,
        "fixef_rm": fixef_rm,
        "collin_tol": 1e-10,
    }
    spec = {
        "dependent": dependent,
        "explanatory": explanatory,
        "controls": [],
        "sample": "synthetic",
        "fixedEffects": fixed_effects,
        "clusterBy": cluster_by,
        "inference": "explicit",
        "identification": "descriptive",
        "execution": {
            "version": 1,
            "reads": [{"name": "p", "inputName": "panel.csv"}],
            "steps": [],
            "data": "p",
            "model": model,
        },
    }
    _, obs_fit = fit_managed_feols(frame, spec=spec, components=component)
    rec = deepcopy(obs_fit["extracted"])
    alias_to_orig = {item["internal"]: item["original"] for item in obs_fit["column_map"]}
    names = ["Intercept" if t["column"] is None else json.dumps(t["column"], ensure_ascii=False) for t in obs_fit["term_map"]]
    rec["coefficients"]["names"] = names
    rec["vcov"]["names"] = names
    rec["dependent"] = spec["dependent"]
    rec["fixed_effects"] = list(spec["fixedEffects"])
    rec["clusters"] = {
        "variables": list(spec["clusterBy"]),
        "counts": {alias_to_orig.get(k, k): v for k, v in obs_fit["extracted"]["clusters"]["counts"].items()},
        "note": obs_fit["extracted"]["clusters"]["note"],
    }
    rec["inference"] = deepcopy(obs_fit["inference"])
    rec["spec"] = json.dumps(
        {k: spec[k] for k in ("dependent", "explanatory", "controls", "fixedEffects", "clusterBy")},
        ensure_ascii=False,
    )
    run_id = str(uuid.uuid4())
    source = {
        "workspaceId": str(uuid.uuid4()),
        "threadId": str(uuid.uuid4()),
        "turnId": "turn-original",
        "runId": run_id,
        "specId": "1" * 16,
        "specRevision": 1,
        "codeSHA256": "a" * 64,
        "resultSHA256": "c" * 64,
        "specSHA256": "d" * 64,
    }
    rec["identity"] = {
        "run_id": run_id,
        "spec_id": "1" * 16,
        "spec_revision": 1,
        "inputs": [{"source_ref": "p", "content_sha256": "e" * 64, "read_sha256": "f" * 64}],
        "code_sha256": "a" * 64,
    }
    rec["analysis_sample"] = {
        "count": len(frame),
        "identity_columns": id_cols,
        "ordered_hash": proof["lineage"]["ordered_hash"],
        "set_hash": proof["lineage"]["set_hash"],
        "source_refs": ["p"],
    }
    metadata = {
        "source": source,
        "spec": spec,
        "sampleProof": proof,
        "preparedProof": proof,
        "components": component,
        "fit": obs_fit,
    }
    return frame, metadata, rec


def _fe_fixture(
    *,
    n_entities: int = 8,
    n_periods: int = 6,
    beta: float = 2.5,
    effects: bool = False,
    intercept: bool = True,
    cluster: bool = False,
    k_adj: bool = False,
    g_adj: bool = False,
):
    n = n_entities * n_periods
    units = np.repeat(np.arange(n_entities), n_periods)
    years = np.tile(np.arange(n_periods), n_entities)
    idx = np.arange(n)
    x = np.sin(idx * 0.71) + years * 0.13 + (units % 17) * 0.21
    noise = np.cos(idx * 1.71) * 0.17
    y = beta * x + noise + ((units % 13) * 0.8 + years * 0.4 if effects else (1.3 if intercept else 0.0))
    frame = pd.DataFrame({
        "y": y,
        "x": x,
        "unit": units,
        "year": years,
        "row_id": pd.Series([f"row:v2:{'b' * 64}:{i + 2}" for i in range(n)], dtype="string"),
    })
    ssc = {"k_adj": k_adj if cluster else True, "k_fixef": "nonnested", "G_adj": g_adj, "G_df": "min"}
    return _fit_feols_bundle(
        frame,
        fixed_effects=["unit", "year"] if effects else [],
        cluster_by=["unit"] if cluster else [],
        intercept=intercept,
        vcov="CRV1" if cluster else "HC1",
        ssc=ssc,
    )


def _sample_bundle_for_verify_sample() -> tuple[bytes, bytes]:
    identity = make_read_identity("a" * 64, {"format": "csv"}, range(1, 13))
    n = 12
    frame = pd.DataFrame({
        "y": [2.0 * i + 0.1 * (i % 3) + 1.0 for i in range(n)],
        "x": [float(i + 1) for i in range(n)],
        "z": [float((i % 4) + 1) for i in range(n)],
        "unit": [i // 3 for i in range(n)],
        "year": [2020 + (i % 3) for i in range(n)],
        "row_id": pd.Series(identity["row_ids"], dtype="string"),
    })
    model = {
        "engine": "pyfixest.feols@0.60.0",
        "intercept": True,
        "weights": None,
        "vcov": "iid",
        "ssc": {"k_adj": True, "k_fixef": "full", "G_adj": False, "G_df": "min"},
        "fixef_rm": "none",
        "collin_tol": 1e-10,
    }
    spec = {
        "dependent": "y",
        "explanatory": ["x"],
        "controls": ["z"],
        "sample": "synthetic",
        "fixedEffects": [],
        "clusterBy": [],
        "inference": "explicit",
        "identification": "descriptive",
        "execution": {
            "version": 1,
            "reads": [{"name": "table", "inputName": "public.csv"}],
            "steps": [],
            "data": "table",
            "model": model,
        },
    }
    components = [("row_id", "table", identity["namespace"])]
    reads = [{"name": "table", "inputName": "public.csv", "receipt": {"sha256": "a" * 64, "rowIdentity": {"namespace": identity["namespace"], "readSha256": identity["read_sha256"]}}}]
    prepared = {"data": frame, "components": components, "reads": reads, "steps": []}
    state = _preview_state(frame, components)
    preview = {
        "schema": "killstata_data_change_preview",
        "version": 1,
        "status": "ready",
        "algorithmVersion": 1,
        "plan": deepcopy(spec["execution"]),
        "planHash": _preview_hash("plan", spec["execution"]),
        "implementation": {"algorithm": "managed_data_preview", "algorithmVersion": 1, "pandas": pd.__version__, "numpy": np.__version__},
        "reads": [{**reads[0], "state": state}],
        "steps": [],
        "final": state,
        "error": None,
    }
    _, obs_fit = fit_managed_feols(frame, spec=spec, components=components)
    roles, _ = _specification(spec)
    originals = list(dict.fromkeys([roles["dependent"], *roles["explanatory"], *roles["controls"], *roles["fixedEffects"], *roles["clusterBy"], "row_id"]))
    column_map = [{"original": c, "internal": f"ksv{i}"} for i, c in enumerate(originals)]
    names = ["Intercept" if t["column"] is None else json.dumps(t["column"], ensure_ascii=False) for t in obs_fit["term_map"]]
    rec = deepcopy(obs_fit["extracted"])
    rec["schema_version"] = 2
    rec["label"] = "sample_verify"
    rec["dependent"] = "y"
    rec["spec"] = json.dumps({k: spec[k] for k in ("dependent", "explanatory", "controls", "fixedEffects", "clusterBy")}, ensure_ascii=False)
    rec["fixed_effects"] = []
    rec["clusters"] = {"variables": [], "counts": {}, "note": None}
    rec["coefficients"]["names"] = names
    rec["vcov"]["names"] = names
    rec["sample"] = {"nobs": n, "used_rows": n, "mask": [True] * n, "mask_note": None, "index": None}
    actual = fingerprint_lineage(frame, components=components)
    rec["identity"] = {
        "run_id": VID,
        "spec_id": "1" * 16,
        "spec_revision": 1,
        "inputs": [{"source_ref": "table", "content_sha256": "a" * 64, "read_sha256": identity["read_sha256"]}],
        "code_sha256": "b" * 64,
    }
    rec["analysis_sample"] = {
        "count": n,
        "identity_columns": ["row_id"],
        "ordered_hash": actual["ordered_hash"],
        "set_hash": actual["set_hash"],
        "source_refs": ["table"],
        "derivation_refs": ["run.observed.json"],
        "alignment": "unknown",
        "reason": "synthetic",
    }
    rec["inference"] = deepcopy(obs_fit["inference"])
    rec["r2_within"] = None
    rec["environment"] = {"python": "3.12.0", "numpy": np.__version__, "pandas": pd.__version__, "scipy": "1.14.0"}
    rec["evidence"] = {"": {"source": "library_extracted", "reason": None}}
    result_raw = _canon_bytes(rec)
    mapping = [[value] for value in frame["row_id"]]
    fit = {
        "schema": "killstata_managed_fit_observations",
        "version": 1,
        "library": "pyfixest",
        "library_version": obs_fit["library_version"],
        "entrypoint": "fit_managed_feols",
        "input": actual,
        "expected": actual,
        "actual": actual,
        "input_mapping": mapping,
        "used_mapping": mapping,
        "expected_positions": list(range(n)),
        "used_positions": list(range(n)),
        "dropped_positions": [],
        "column_map": column_map,
        "term_map": obs_fit["term_map"],
        "dropped_terms": [],
        "has_intercept": True,
        "parameters": {**roles, "model": model},
        "physical_count": n,
        "statistical_nobs": n,
        "inference": rec["inference"],
        "extracted": {},
    }
    observations = {
        "schema": "killstata_managed_execution_observations",
        "version": 2,
        "workspaceId": "22222222-2222-4222-8222-222222222222",
        "threadId": "33333333-3333-4333-8333-333333333333",
        "turnId": "real-turn",
        "runId": VID,
        "specId": "1" * 16,
        "specRevision": 1,
        "codeSHA256": "b" * 64,
        "reads": reads,
        "steps": [],
        "fit": fit,
        "result": {"path": "model.result.json", "sha256": _sha256_bytes(result_raw), "bytes": len(result_raw)},
        "preview": {"path": "data.preview.observed.json", "sha256": _sha256_bytes(_canon_bytes(preview)), "bytes": len(_canon_bytes(preview))},
    }
    sample_raw = freeze_verification_sample(prepared, preview, observations, result_raw, spec)
    return sample_raw, result_raw


def _oracle_meta(frame: pd.DataFrame, result_raw: bytes, spec: dict) -> tuple[dict, dict]:
    ident = make_read_identity("a" * 64, {"format": "csv"}, range(1, len(frame) + 1))
    stamped = frame.copy()
    stamped["__ks_oracle_row"] = pd.Series(ident["row_ids"], dtype="string")
    proof = fingerprint_frame(stamped, components=[("__ks_oracle_row", "p", ident["namespace"])])
    spec_raw = json.dumps(spec, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    source_meta = {
        "workspaceId": "22222222-2222-4222-8222-222222222222",
        "threadId": "33333333-3333-4333-8333-333333333333",
        "runId": VID,
        "resultSHA256": _sha256_bytes(result_raw),
        "specSHA256": _sha256_bytes(spec_raw),
    }
    sample_proof = {
        "physicalCount": len(frame),
        "statisticalNobs": len(frame),
        "orderedHash": proof["lineage"]["ordered_hash"],
        "setHash": proof["lineage"]["set_hash"],
        "matrixHash": proof["contentHash"],
    }
    return source_meta, sample_proof


def _load_oracles():
    try:
        return importlib.import_module("killstata_econometrics_engine.verification_oracles")
    except ModuleNotFoundError:
        _awaiting("M3", "F9 runtime oracle", "killstata_econometrics_engine.verification_oracles does not exist yet")


# ============================================================================
# Feature 2: 6-Dim Deterministic Profiling (Tiers 1 & 2)
# Note: Dictionary-vs-profile cross-check lives in Gateway data-dictionary.ts
#       (checkDictionaryProfileConsistency) and is tested in e2e_upgrade_pipeline.test.ts.
# ============================================================================

@pytest.mark.parametrize("fixture_name,min_rows", [
    ("synthetic_panel_predictors.csv", 48),
    ("synthetic_panel_outcomes.csv", 50),
    ("card1995.csv", 3000),
    ("mpdta_did.csv", 2000),
])
def test_f2_tier1_profile_table_baseline_and_byte_invariance(fixture_name: str, min_rows: int) -> None:
    src = FIXTURES_DIR / fixture_name
    before = _sha256(src)
    prof = profile_table(src, cache=False)
    assert prof["schema"] == "killstata_data_profile"
    assert prof["version"] == 2
    assert prof["table"]["rows"] >= min_rows
    assert _sha256(src) == before


def test_f2_tier1_select_profile_projection() -> None:
    prof = profile_table(FIXTURES_DIR / "synthetic_panel_predictors.csv", cache=False)
    col_name = prof["columns"][0]["name"]
    sub = select_profile(prof, columns=[col_name], sections=["columns", "keyCandidates"])
    assert sub["table"]["rows"] == 48
    assert len(sub["columns"]) == 1
    assert sub["columns"][0]["name"] == col_name


@pytest.mark.parametrize("anomaly_kind", [
    "sentinel_values",
    "iqr_skew_outliers",
    "panel_gaps",
    "constant_column",
    "whitespace_case_drift",
])
def test_f2_tier2_six_dim_profiling_checks(tmp_path: Path, anomaly_kind: str) -> None:
    csv_path = tmp_path / f"{anomaly_kind}.csv"
    if anomaly_kind == "sentinel_values":
        df = pd.DataFrame({
            "unit": [1, 1, 2, 2, 3, 3],
            "year": [2020, 2021, 2020, 2021, 2020, 2021],
            "y": [10.0, -9999.0, 12.0, 99999.0, 11.0, 13.0],
        })
        expected_code, expected_col = "numeric_sentinel_codes", "y"
    elif anomaly_kind == "iqr_skew_outliers":
        df = pd.DataFrame({
            "unit": [i // 4 + 1 for i in range(24)],
            "year": [2018 + (i % 4) for i in range(24)],
            "y": [10.0 + (i % 5) * 0.2 for i in range(23)] + [50000.0],
        })
        expected_code, expected_col = "extreme_outliers", "y"
    elif anomaly_kind == "panel_gaps":
        df = pd.DataFrame({
            "unit": [1, 1, 2, 2],
            "year": [2018, 2022, 2018, 2019],
            "y": [1.0, 2.0, 3.0, 4.0],
        })
        expected_code, expected_col = "panel_time_gap", "year"
    elif anomaly_kind == "constant_column":
        df = pd.DataFrame({
            "unit": [1, 2, 3, 4],
            "year": [2020, 2021, 2020, 2021],
            "const_flag": [1, 1, 1, 1],
            "y": [1.0, 2.0, 3.0, 4.0],
        })
        expected_code, expected_col = "constant_or_near_constant", "const_flag"
    else:
        df = pd.DataFrame({
            "unit": [1, 2, 3, 4],
            "year": [2020, 2021, 2020, 2021],
            "city": ["Beijing ", "beijing", "BEIJING", "Shanghai"],
            "y": [1.0, 2.0, 3.0, 4.0],
        })
        expected_code, expected_col = "entity_id_drift", "city"

    df.to_csv(csv_path, index=False)
    prof = profile_table(csv_path, cache=False)
    assert prof["schema"] == "killstata_data_profile"
    match = next(
        (s for s in prof.get("suspicions", []) if s.get("code") == expected_code and s.get("column") == expected_col),
        None,
    )
    assert match is not None, f"Missing {expected_code} on {expected_col}: {prof.get('suspicions')}"
    obs = match["observed"]
    if anomaly_kind == "sentinel_values":
        assert obs["sentinels"] == {"-9999": 1, "99999": 1}
        assert obs["totalSentinelRows"] == 2
    elif anomaly_kind == "iqr_skew_outliers":
        assert obs["n"] == 24
        assert obs["upperOutliers"] >= 1
        assert obs["outlierCount"] >= 1
        assert not any(s["code"] == "constant_or_near_constant" and s["column"] == "year" for s in prof["suspicions"])
    elif anomaly_kind == "panel_gaps":
        assert obs["globalYearGaps"] == [[2019, 2022]]
        assert obs["entityInteriorGapCount"] >= 1
    elif anomaly_kind == "constant_column":
        const_col = next(c for c in prof["columns"] if c["name"] == "const_flag")
        assert const_col["constant"] is True
        assert obs["kind"] == "constant"
    else:
        assert obs["trimmedWhitespaceCount"] >= 1
        assert obs["collisionGroupCount"] == 1


# ============================================================================
# Feature 3: Managed Cleaning Primitives & Unit Delta (Tiers 1 & 2)
# ============================================================================

@pytest.mark.parametrize("case_kind", ["filter", "winsor", "merge_1to1", "no_unit_step_unknown", "invalid_manifest_uuid"])
def test_f3_tier1_managed_cleaning_baseline(tmp_path: Path, case_kind: str) -> None:
    ws_root, managed, run_id = _make_managed_workspace(tmp_path)
    p1 = managed / "inputs" / "panel.csv"
    p2 = managed / "inputs" / "ctrl.csv"
    p1.write_text("unit,year,y,x\n1,2020,1.0,2.0\n1,2021,3.0,4.0\n2,2020,5.0,6.0\n2,2021,7.0,8.0\n", encoding="utf-8")
    p2.write_text("unit,year,z\n1,2020,0.5\n1,2021,0.6\n2,2020,0.7\n2,2021,0.8\n", encoding="utf-8")

    if case_kind == "invalid_manifest_uuid":
        bad_manifest = tmp_path.resolve() / "not-a-uuid" / "manifest.json"
        bad_manifest.parent.mkdir(parents=True, exist_ok=True)
        bad_manifest.write_text("{}", encoding="utf-8")
        frame, preview = prepare_managed_data_with_preview(
            bad_manifest,
            {
                "version": 1,
                "reads": [{"name": "a", "inputName": "panel.csv"}],
                "steps": [],
                "data": "a",
                "model": {
                    "engine": "pyfixest.feols@0.60.0",
                    "intercept": True,
                    "weights": None,
                    "vcov": "HC1",
                    "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": False, "G_df": "min"},
                    "fixef_rm": "none",
                    "collin_tol": 1e-10,
                },
            },
        )
        assert frame is None and preview["status"] == "failed"
        return

    manifest = _write_manifest(ws_root, managed, run_id, {"a": p1, "b": p2} if case_kind == "merge_1to1" else {"a": p1})
    if case_kind == "filter":
        steps = [{"kind": "filter", "input": "a", "output": "clean", "predicates": [{"column": "y", "op": "gt", "value": 2.0}], "match": "all", "missing": "exclude"}]
    elif case_kind == "winsor":
        steps = [{"kind": "winsor", "input": "a", "output": "clean", "columns": ["x"], "lower": 0.05, "upper": 0.95, "by": [], "interpolation": "linear", "missing": "preserve"}]
    elif case_kind == "merge_1to1":
        steps = [{"kind": "merge", "left": "a", "right": "b", "output": "clean", "leftOn": ["unit", "year"], "rightOn": ["unit", "year"], "relationship": "one_to_one", "how": "inner", "suffixes": ["", "_r"]}]
    else:
        steps = [{"kind": "filter", "input": "a", "output": "clean", "predicates": [{"column": "year", "op": "ge", "value": 2020}], "match": "all", "missing": "exclude"}]

    plan = {
        "version": 1,
        "reads": [{"name": "a", "inputName": "panel.csv"}] + ([{"name": "b", "inputName": "ctrl.csv"}] if case_kind == "merge_1to1" else []),
        "steps": steps,
        "data": "clean",
        "model": {
            "engine": "pyfixest.feols@0.60.0",
            "intercept": True,
            "weights": None,
            "vcov": "HC1",
            "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": False, "G_df": "min"},
            "fixef_rm": "none",
            "collin_tol": 1e-10,
        },
    }
    prepared, preview = prepare_managed_data_with_preview(manifest, plan)
    assert prepared is not None and preview["status"] == "ready", preview.get("error")
    if case_kind == "no_unit_step_unknown":
        assert preview["final"]["statistics"]["units"] == {"status": "unknown", "count": None, "keys": None}


@pytest.mark.parametrize("primitive", ["coerce_numeric", "pad_code", "deduplicate", "dropna", "unit_delta_changed"])
def test_f3_tier2_expanded_cleaning_primitives_and_unit_delta(tmp_path: Path, primitive: str) -> None:
    ws_root, managed, run_id = _make_managed_workspace(tmp_path)
    p1 = managed / "inputs" / "dirty.csv"
    p1.write_text('code,year,y,x\n123,2020,10.0,"1,234.5"\n123,2020,10.0,1.5\n45,2021,20.0,bad\n7,2021,30.0,\n', encoding="utf-8")
    manifest = _write_manifest(ws_root, managed, run_id, {"a": p1})

    if primitive == "coerce_numeric":
        step = {"kind": "coerce_numeric", "input": "a", "output": "clean", "columns": ["x"], "on_error": "null", "strip_commas": True}
    elif primitive == "pad_code":
        step = {"kind": "pad_code", "input": "a", "output": "clean", "columns": ["code"], "width": 6, "fillchar": "0", "side": "left"}
    elif primitive == "deduplicate":
        step = {"kind": "deduplicate", "input": "a", "output": "clean", "subset": ["code", "year"], "keep": "first", "missing": "preserve", "order_by": []}
    elif primitive == "dropna":
        step = {"kind": "dropna", "input": "a", "output": "clean", "subset": ["x"], "how": "any"}
    else:
        step = {"kind": "unit", "input": "a", "output": "clean", "column": "y", "factor": 100.0, "from": "元", "to": "百元"}

    base_model = {
        "engine": "pyfixest.feols@0.60.0",
        "intercept": True,
        "weights": None,
        "vcov": "HC1",
        "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": False, "G_df": "min"},
        "fixef_rm": "none",
        "collin_tol": 1e-10,
    }
    plan = {"version": 1, "reads": [{"name": "a", "inputName": "dirty.csv"}], "steps": [step], "data": "clean", "model": base_model}
    prepared, preview = prepare_managed_data_with_preview(manifest, plan)
    if preview["status"] == "failed" and (preview.get("error") or {}).get("field") == "step.kind":
        _awaiting("M1", f"F3 primitive {primitive}", f"managed_data does not accept step kind={primitive}")

    assert prepared is not None and preview["status"] == "ready", preview.get("error")
    if primitive == "coerce_numeric":
        assert str(prepared["data"]["x"].dtype) == "Float64"
        assert float(prepared["data"]["x"].iloc[0]) == 1234.5
        assert pd.isna(prepared["data"]["x"].iloc[2])
        assert preview["steps"][0]["changed"]["columns"]["x"] == 3
        raise_plan = {
            "version": 1,
            "reads": [{"name": "a", "inputName": "dirty.csv"}],
            "steps": [{"kind": "coerce_numeric", "input": "a", "output": "clean", "columns": ["x"], "on_error": "raise", "strip_commas": True}],
            "data": "clean",
            "model": base_model,
        }
        bad_prep, bad_prev = prepare_managed_data_with_preview(manifest, raise_plan)
        assert bad_prep is None and bad_prev["status"] == "failed"
    elif primitive == "pad_code":
        assert str(prepared["data"]["code"].iloc[0]) == "000123"
        assert str(prepared["data"]["code"].dtype) == "string"
    elif primitive == "deduplicate":
        assert len(prepared["data"]) == 3
    elif primitive == "dropna":
        assert len(prepared["data"]) == 3
    else:
        units = preview["final"]["statistics"]["units"]
        assert units == {"status": "changed", "count": 4, "keys": ["y"]}


# ============================================================================
# Feature 4: Pre-Modeling Data Quality Gate (Tiers 1 & 2)
# ============================================================================

@pytest.mark.parametrize("baseline_case", [
    "clean_csv_passes",
    "multi_entity_panel_passes",
    "missing_column_rejected",
])
def test_f4_tier1_data_input_validation_baseline(tmp_path: Path, baseline_case: str) -> None:
    csv = tmp_path / f"{baseline_case}.csv"
    csv.write_text("unit,year,y,x\n1,2020,2.5,1.0\n1,2021,3.5,2.0\n2,2020,4.5,3.0\n2,2021,5.5,4.0\n", encoding="utf-8")
    if baseline_case == "missing_column_rejected":
        with pytest.raises(EngineError) as caught:
            profile_table(csv, time_columns=["missing_col"], cache=False)
        assert caught.value.code == "DATA_COLUMN_MISSING"
        return
    prof = profile_table(csv, cache=False)
    assert prof["table"]["rows"] == 4
    gate = evaluate_quality_gate(
        pd.read_csv(csv),
        model_columns=["y", "x", "unit", "year"],
        numeric_columns=["y", "x"],
        key_columns=["unit", "year"],
    )
    assert gate["status"] == "passed" and gate["blocked"] is False


@pytest.mark.parametrize("rejection_case", [
    "unconfirmed_xlsx_rejected",
    "empty_rows_rejected",
])
def test_f4_tier2_input_rejections(tmp_path: Path, rejection_case: str) -> None:
    if rejection_case == "unconfirmed_xlsx_rejected":
        openpyxl = pytest.importorskip("openpyxl")
        xlsx = tmp_path / "unconfirmed.xlsx"
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(["unit", "year", "y"])
        ws.append([1, 2020, 1.0])
        wb.save(xlsx)
        with pytest.raises(EngineError) as caught:
            profile_table(xlsx, cache=False)
        assert caught.value.code == "READ_SPEC_REQUIRED"
        return

    csv = tmp_path / "empty.csv"
    csv.write_text("unit,year,y\n", encoding="utf-8")
    prof = profile_table(csv, cache=False)
    assert prof["table"]["rows"] == 0
    empty_df = pd.DataFrame({"unit": pd.Series([], dtype="int64"), "year": pd.Series([], dtype="int64"), "y": pd.Series([], dtype="float64")})
    with pytest.raises(EngineError) as caught:
        enforce_quality_gate(empty_df, model_columns=["y"], numeric_columns=["y"], key_columns=["unit", "year"])
    assert caught.value.code == "INVALID_ARGUMENT"
    assert caught.value.field == "qualityGate"
    assert caught.value.details["qualityGate"]["checks"][0]["code"] == "non_zero_sample"


@pytest.mark.parametrize("gate_case", [
    "duplicate_panel_keys",
    "null_panel_keys",
    "zero_post_filter_rows",
    "unparsed_string_in_model_col",
    "excessive_sample_loss_gate",
])
def test_f4_tier2_pre_modeling_quality_gate(gate_case: str) -> None:
    if gate_case == "duplicate_panel_keys":
        df = pd.DataFrame({"unit": [1, 1, 2], "year": [2020, 2020, 2021], "y": [1.0, 2.0, 3.0], "x": [0.5, 0.6, 0.7]})
        summary = evaluate_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
        assert summary["blocked"] is True
        chk = next(c for c in summary["checks"] if c["code"] == "key_uniqueness")
        assert chk["status"] == "blocked" and chk["details"]["duplicateRows"] == 2
        with pytest.raises(EngineError) as caught:
            enforce_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
        assert caught.value.field == "qualityGate"
    elif gate_case == "null_panel_keys":
        df = pd.DataFrame({"unit": pd.Series([1, pd.NA, 2], dtype="Int64"), "year": [2020, 2021, 2020], "y": [1.0, 2.0, 3.0], "x": [0.5, 0.6, 0.7]})
        summary = evaluate_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
        assert summary["blocked"] is True
        chk = next(c for c in summary["checks"] if c["code"] == "key_uniqueness")
        assert chk["status"] == "blocked" and chk["details"]["nullKeyRows"] == 1
        with pytest.raises(EngineError):
            enforce_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
    elif gate_case == "zero_post_filter_rows":
        df = pd.DataFrame({"unit": pd.Series([], dtype="int64"), "year": pd.Series([], dtype="int64"), "y": pd.Series([], dtype="float64"), "x": pd.Series([], dtype="float64")})
        summary = evaluate_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
        assert summary["blocked"] is True
        chk = next(c for c in summary["checks"] if c["code"] == "non_zero_sample")
        assert chk["status"] == "blocked" and chk["details"]["effectiveRows"] == 0
        with pytest.raises(EngineError):
            enforce_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
    elif gate_case == "unparsed_string_in_model_col":
        df = pd.DataFrame({"unit": [1, 2, 3, 4], "year": [2020, 2021, 2020, 2021], "y": [1.0, 2.0, 3.0, 4.0], "x": pd.Series(["1.0", "bad", "3.0", "4.0"], dtype="string")})
        summary = evaluate_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
        assert summary["blocked"] is True
        chk = next(c for c in summary["checks"] if c["code"] == "model_columns_valid")
        assert chk["status"] == "blocked" and "x" in chk["details"]["invalidNumericColumns"]
        with pytest.raises(EngineError):
            enforce_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
    else:
        df = pd.DataFrame({"unit": [1, 2, 3, 4], "year": [2020, 2021, 2020, 2021], "y": [1.0, 2.0, 3.0, 4.0], "x": [0.5, 0.6, 0.7, 0.8]})
        blocked = evaluate_quality_gate(
            df,
            model_columns=["y", "x"],
            numeric_columns=["y", "x"],
            key_columns=["unit", "year"],
            start_rows=10,
            loss_threshold=0.5,
            acknowledge_sample_loss=False,
        )
        assert blocked["blocked"] is True
        chk = next(c for c in blocked["checks"] if c["code"] == "excessive_sample_loss")
        assert chk["status"] == "blocked"
        with pytest.raises(EngineError):
            enforce_quality_gate(df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"], start_rows=10, loss_threshold=0.5)
        ack = enforce_quality_gate(
            df,
            model_columns=["y", "x"],
            numeric_columns=["y", "x"],
            key_columns=["unit", "year"],
            start_rows=10,
            loss_threshold=0.5,
            acknowledge_sample_loss=True,
        )
        assert ack["status"] == "warning" and ack["blocked"] is False and ack["acknowledged"] is True


# ============================================================================
# Feature 8: FWL/Sparse FE & ssc SE Alignment in verification.py (Tiers 1 & 2)
# ============================================================================

@pytest.mark.parametrize("case", [
    "ols_intercept",
    "ols_no_intercept",
    "fe_crv1_baseline",
    "rank_absorption_different",
    "disconnected_fe_different",
])
def test_f8_tier1_verification_baseline(case: str) -> None:
    if case == "ols_intercept":
        data = _fe_fixture(effects=False, intercept=True)
        rep = _verify_frame(*data, verification_id=VID, checks=("row_permutation", "irrelevant_column", "ols_scale"))
        assert rep["executionOutcome"] == "completed"
        assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("coefficient", "inference"))
    elif case == "ols_no_intercept":
        data = _fe_fixture(effects=False, intercept=False)
        rep = _verify_frame(*data, verification_id=VID, checks=("row_permutation", "ols_scale"))
        assert rep["executionOutcome"] == "completed"
        assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("coefficient", "inference"))
    elif case == "fe_crv1_baseline":
        data = _fe_fixture(effects=True, cluster=True, k_adj=False, g_adj=False)
        rep = _verify_frame(*data, verification_id=VID, checks=("row_permutation", "entity_relabel"))
        assert rep["executionOutcome"] == "completed"
        assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("coefficient", "inference"))
    elif case == "rank_absorption_different":
        frame, meta, rec = _fe_fixture(effects=True, cluster=True)
        frame["x"] = frame["unit"].astype(float)
        rep = _verify_frame(frame, meta, rec, verification_id=VID, checks=())
        assert rep["diagnostics"][0]["status"] == "different"
    else:
        frame, meta, rec = _fe_fixture(effects=True, cluster=True)
        frame["x"] = (frame["unit"] + frame["year"]).astype(float)
        rep = _verify_frame(frame, meta, rec, verification_id=VID, checks=())
        assert rep["diagnostics"][0]["status"] == "different"


@pytest.mark.parametrize("case", [
    "high_dim_600_fe",
    "high_dim_1000_fe",
    "fe_crv1_ssc_k_g_adj",
    "fe_only_no_cluster_comparable",
    "tampered_result_coefficient",
    "tampered_sample_json_sha256_rejected",
])
def test_f8_tier2_fwl_sparse_fe_and_ssc_alignment(case: str) -> None:
    if case == "tampered_sample_json_sha256_rejected":
        sample_raw, result_raw = _sample_bundle_for_verify_sample()
        good_sha = _sha256_bytes(sample_raw)
        baseline = verify_sample(sample_raw, result_raw, expected_sample_sha256=good_sha, verification_id=VID, checks=())
        assert baseline["executionOutcome"] == "completed"
        assert all(i["status"] == "matched" for i in baseline["items"] if i["scope"] in ("coefficient", "inference"))

        with pytest.raises(EngineError) as caught_sha:
            verify_sample(sample_raw + b" ", result_raw, expected_sample_sha256=good_sha, verification_id=VID, checks=())
        assert caught_sha.value.field == "sample.sha256"

        doc = json.loads(sample_raw)
        doc["columns"][0]["values"][0][1] = 999.0
        tampered_raw = _canon_bytes(doc)
        tampered_sha = _sha256_bytes(tampered_raw)
        with pytest.raises(EngineError):
            verify_sample(tampered_raw, result_raw, expected_sample_sha256=tampered_sha, verification_id=VID, checks=())
        return

    if case == "tampered_result_coefficient":
        frame, meta, rec = _fe_fixture(effects=True, cluster=True)
        bad_rec = deepcopy(rec)
        bad_rec["coefficients"]["estimate"][0] += 5.0
        rep = _verify_frame(frame, meta, bad_rec, verification_id=VID, checks=())
        coef_item = next(i for i in rep["items"] if i["scope"] == "coefficient")
        assert coef_item["status"] == "different"
        return

    if case in ("high_dim_600_fe", "high_dim_1000_fe"):
        n_ent = 600 if case == "high_dim_600_fe" else 1000
        frame = pd.DataFrame({
            "unit": np.repeat(np.arange(n_ent), 2),
            "year": np.tile([2020, 2021], n_ent),
            "x": np.sin(np.arange(n_ent * 2) * 0.37),
        })
        frame["y"] = 2.5 * frame["x"] + (frame["unit"] % 19) * 0.2 + (frame["year"] - 2020) * 0.4 + np.cos(np.arange(n_ent * 2) * 0.91) * 0.05
        frame["row_id"] = pd.Series([f"row:v2:{'b' * 64}:{i + 2}" for i in range(len(frame))], dtype="string")
        bundle = _fit_feols_bundle(
            frame,
            fixed_effects=["unit", "year"],
            cluster_by=["unit"],
            vcov="CRV1",
            ssc={"k_adj": False, "k_fixef": "nonnested", "G_adj": False, "G_df": "min"},
        )
        rep = _verify_frame(*bundle, verification_id=VID, checks=())
        if rep["executionOutcome"] == "resource_limit":
            _awaiting("M3", f"F8 {case}", "verification.py still hits 512-column dense matrix resource_limit")
        assert rep["executionOutcome"] == "completed"
        assert rep["diagnostics"][0]["status"] == "matched"
        coef_item = next(i for i in rep["items"] if i["scope"] == "coefficient")
        assert coef_item["status"] == "matched"
        assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference"))
        return

    if case == "fe_crv1_ssc_k_g_adj":
        data = _fe_fixture(effects=True, cluster=True, k_adj=True, g_adj=True)
    else:
        data = _fe_fixture(effects=True, cluster=False)
    rep = _verify_frame(*data, verification_id=VID, checks=())
    assert rep["executionOutcome"] == "completed"
    coef_item = next(i for i in rep["items"] if i["scope"] == "coefficient")
    se_item = next(i for i in rep["items"] if i["name"].startswith("std_error:"))
    assert coef_item["status"] == "matched"
    if se_item["status"] == "not_comparable":
        _awaiting("M3", f"F8 {case}", "verification.py still marks SE as not_comparable")
    assert se_item["status"] == "matched"
    assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("coefficient", "inference"))


# ============================================================================
# Feature 9: Runtime Oracles (did, iv, rdd, psm, free OLS) (Tiers 1 & 2)
# ============================================================================

@pytest.mark.parametrize("method_id,fixture_name,args", [
    ("iv_test", "card1995.csv", {"dependentVar": "lwage", "treatmentVar": "educ", "covariates": ["exper", "expersq", "black", "south", "smsa"], "instrumentVars": ["nearc4"], "covariance": "robust"}),
    ("rdd_sharp", "rdrobust_senate.csv", {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0}),
    ("did2s", "mpdta_did.csv", {"dependentVar": "lemp", "treatmentVar": "did2s_treated", "entityVar": "countyreal", "timeVar": "year", "relativeTimeVar": "event_time", "clusterVar": "countyreal", "covariates": [], "referencePeriod": -1.0}),
    ("psm_matching", "nsw_dw_analysis.csv", {"dependentVar": "re78", "treatmentVar": "treat", "analysisUnitVar": "unit_id", "preTreatmentAggregation": "not_applicable", "covariates": ["age", "age_squared", "education", "black", "hispanic", "nodegree"]}),
    ("psm_ipw", "nsw_dw_analysis.csv", {"dependentVar": "re78", "treatmentVar": "treat", "analysisUnitVar": "unit_id", "preTreatmentAggregation": "not_applicable", "covariates": ["age", "age_squared", "education", "black", "hispanic", "nodegree"]}),
])
def test_f9_tier1_protocol_methods_execute_on_locked_fixtures(tmp_path: Path, method_id: str, fixture_name: str, args: dict) -> None:
    data_path = FIXTURES_DIR / fixture_name
    if method_id == "rdd_sharp":
        clean = pd.read_csv(data_path).dropna(subset=["vote", "margin"])
        data_path = tmp_path / "rdrobust_clean.csv"
        clean.to_csv(data_path, index=False)
    res = handle_request({
        "protocol_version": 1,
        "request_id": f"e2e-{method_id}",
        "operation": "execute",
        "payload": {"method_id": method_id, "data_path": str(data_path), "output_dir": str(tmp_path / method_id), "arguments": args},
    })
    assert res["ok"], res.get("error")
    payload = res["result"]["payload"]
    result_file = Path(payload["resultPath"])
    assert result_file.is_file()
    disk_res = json.loads(result_file.read_text(encoding="utf-8"))
    if method_id == "iv_test":
        assert payload["rowsUsed"] == 3010
        assert payload["comparison"]["ivEstimate"] == pytest.approx(0.1322887692713266, rel=1e-6)
        assert payload["weakInstrument"]["firstStageFStat"] == pytest.approx(17.554139677532312, rel=1e-6)
        assert disk_res["comparison"]["ivEstimate"] == pytest.approx(payload["comparison"]["ivEstimate"])
    elif method_id == "rdd_sharp":
        assert payload["rowsUsed"] == 1297
        assert payload["primary"]["estimate"] == pytest.approx(7.506502470585367, rel=1e-6)
        assert payload["bandwidth"]["h"] > 0
        assert Path(payload["coefficientsPath"]).is_file()
    elif method_id == "did2s":
        assert payload["rowsUsed"] == 2500
        assert payload["primary"]["estimate"] == pytest.approx(-0.03106692715021164, rel=1e-6)
        assert payload["clusterCounts"] == {"countyreal": 500}
        assert Path(payload["coefficientsPath"]).is_file()
    elif method_id == "psm_matching":
        assert payload["rowsUsed"] == 445
        assert payload["att"] == pytest.approx(2195.218275563063, rel=1e-6)
        assert payload["postMatchMaxAbsSmd"] < payload["preMatchMaxAbsSmd"]
    else:
        assert payload["rowsUsed"] == 445
        assert payload["ate"] == pytest.approx(1630.8240450491185, rel=1e-6)
        assert payload["weightedMaxAbsSmd"] < 0.05


@pytest.mark.parametrize("oracle_kind", ["did2s", "iv_2sls", "rdd_sharp", "psm_matching", "free_ols", "tampered_oracle_diff"])
def test_f9_tier2_runtime_oracle_module_promotion(tmp_path: Path, oracle_kind: str) -> None:
    oracles = _load_oracles()
    if oracle_kind in ("did2s", "tampered_oracle_diff"):
        frame = pd.read_csv(FIXTURES_DIR / "mpdta_did.csv")
        spec = {
            "dependentVar": "lemp",
            "treatmentVar": "did2s_treated",
            "entityVar": "countyreal",
            "timeVar": "year",
            "relativeTimeVar": "event_time",
            "clusterVar": "countyreal",
            "covariates": [],
            "referencePeriod": -1.0,
        }
        res = handle_request({
            "protocol_version": 1,
            "request_id": f"e2e-oracle-{oracle_kind}",
            "operation": "execute",
            "payload": {"method_id": "did2s", "data_path": str(FIXTURES_DIR / "mpdta_did.csv"), "output_dir": str(tmp_path / oracle_kind), "arguments": spec},
        })
        assert res["ok"], res.get("error")
        result_path = Path(res["result"]["payload"]["resultPath"])
        if oracle_kind == "tampered_oracle_diff":
            doc = json.loads(result_path.read_text(encoding="utf-8"))
            doc["primary"]["estimate"] += 5.0
            result_raw = json.dumps(doc).encode("utf-8")
        else:
            result_raw = result_path.read_bytes()
        source_meta, sample_proof = _oracle_meta(frame, result_raw, spec)
        rep = oracles.verify_oracle(
            method="did2s",
            frame=frame,
            spec=spec,
            result_raw=result_raw,
            verification_id=VID,
            source_meta=source_meta,
            sample_proof=sample_proof,
            checks=("row_permutation", "entity_relabel"),
        )
        assert rep["schema"] == "killstata_verification"
        assert rep["executionOutcome"] == "completed"
        if oracle_kind == "tampered_oracle_diff":
            assert any(i["status"] == "different" for i in rep["items"] if i["scope"] == "coefficient")
        else:
            assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient"))
            assert all(i["status"] == "matched" for i in rep["items"] if i["name"].startswith("std_error:") and "::-inf" not in i["name"])
            assert rep["diagnostics"][0]["name"] == "pretrend_wald" and rep["diagnostics"][0]["status"] == "matched"
        return

    if oracle_kind == "iv_2sls":
        frame = pd.read_csv(FIXTURES_DIR / "card1995.csv")
        args = {
            "dependentVar": "lwage",
            "treatmentVar": "educ",
            "covariates": ["exper", "expersq", "black", "south", "smsa"],
            "instrumentVars": ["nearc4"],
            "covariance": "robust",
            "instrumentJustification": "College proximity instrument",
        }
        res = handle_request({
            "protocol_version": 1,
            "request_id": "e2e-oracle-iv2sls",
            "operation": "execute",
            "payload": {"method_id": "iv_2sls", "data_path": str(FIXTURES_DIR / "card1995.csv"), "output_dir": str(tmp_path / "iv2sls"), "arguments": args},
        })
        assert res["ok"], res.get("error")
        result_raw = Path(res["result"]["payload"]["resultPath"]).read_bytes()
        source_meta, sample_proof = _oracle_meta(frame, result_raw, args)
        rep = oracles.verify_oracle(
            method="iv_2sls",
            frame=frame,
            spec=args,
            result_raw=result_raw,
            verification_id=VID,
            source_meta=source_meta,
            sample_proof=sample_proof,
            checks=("row_permutation",),
        )
        assert rep["executionOutcome"] == "completed"
        assert any(i["name"] == "first_stage_stat" and i["status"] == "matched" for i in rep["items"])
        assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference"))
        return

    if oracle_kind == "rdd_sharp":
        clean_path = tmp_path / "rdrobust_clean.csv"
        frame = pd.read_csv(FIXTURES_DIR / "rdrobust_senate.csv").dropna(subset=["vote", "margin"]).reset_index(drop=True)
        frame.to_csv(clean_path, index=False)
        spec = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0}
        res = handle_request({
            "protocol_version": 1,
            "request_id": "e2e-oracle-rdd",
            "operation": "execute",
            "payload": {"method_id": "rdd_sharp", "data_path": str(clean_path), "output_dir": str(tmp_path / "rdd"), "arguments": spec},
        })
        assert res["ok"], res.get("error")
        result_raw = Path(res["result"]["payload"]["resultPath"]).read_bytes()
        source_meta, sample_proof = _oracle_meta(frame, result_raw, spec)
        rep = oracles.verify_oracle(
            method="rdd_sharp",
            frame=frame,
            spec=spec,
            result_raw=result_raw,
            verification_id=VID,
            source_meta=source_meta,
            sample_proof=sample_proof,
            checks=("row_permutation",),
        )
        assert rep["executionOutcome"] == "completed"
        conv_item = next(i for i in rep["items"] if i["name"] == "coefficient:conventional")
        assert conv_item["status"] == "matched"
        assert any(d["name"] == "rdd_ik_bandwidth" and d["status"] == "matched" for d in rep["diagnostics"])
        return

    if oracle_kind == "psm_matching":
        frame = pd.read_csv(FIXTURES_DIR / "nsw_dw_analysis.csv")
        spec = {
            "dependentVar": "re78",
            "treatmentVar": "treat",
            "analysisUnitVar": "unit_id",
            "preTreatmentAggregation": "not_applicable",
            "covariates": ["age", "age_squared", "education", "black", "hispanic", "nodegree"],
        }
        res = handle_request({
            "protocol_version": 1,
            "request_id": "e2e-oracle-psm",
            "operation": "execute",
            "payload": {"method_id": "psm_matching", "data_path": str(FIXTURES_DIR / "nsw_dw_analysis.csv"), "output_dir": str(tmp_path / "psm"), "arguments": spec},
        })
        assert res["ok"], res.get("error")
        result_raw = Path(res["result"]["payload"]["resultPath"]).read_bytes()
        source_meta, sample_proof = _oracle_meta(frame, result_raw, spec)
        rep = oracles.verify_oracle(
            method="psm_matching",
            frame=frame,
            spec=spec,
            result_raw=result_raw,
            verification_id=VID,
            source_meta=source_meta,
            sample_proof=sample_proof,
            checks=("row_permutation",),
        )
        assert rep["executionOutcome"] == "completed"
        assert next(i for i in rep["items"] if i["name"] == "att")["status"] == "matched"
        assert next(d for d in rep["diagnostics"] if d["name"] == "psm_balance_smd")["status"] == "matched"
        return

    # free_ols
    import statsmodels.formula.api as smf

    n = 60
    rng = np.random.default_rng(42)
    x1 = rng.normal(size=n)
    x2 = rng.normal(size=n)
    y = 1.5 + 2.0 * x1 - 0.8 * x2 + rng.normal(scale=0.3, size=n)
    frame = pd.DataFrame({"y": y, "x1": x1, "x2": x2})
    fit = smf.ols("y ~ x1 + x2", data=frame).fit(cov_type="HC1", use_t=True)
    out_file = tmp_path / "free_ols.json"
    save_result(fit, out_file, data=frame, label="free_ols", csv_table=False)
    result_raw = out_file.read_bytes()
    spec = {"dependent": "y", "fixedEffects": [], "clusterBy": []}
    source_meta, sample_proof = _oracle_meta(frame, result_raw, spec)
    rep = oracles.verify_oracle(
        method="free_ols",
        frame=frame,
        spec=spec,
        result_raw=result_raw,
        verification_id=VID,
        source_meta=source_meta,
        sample_proof=sample_proof,
        checks=("row_permutation", "ols_scale"),
    )
    assert rep["executionOutcome"] == "completed"
    assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference"))


# ============================================================================
# Tier 3 (Pairwise Cross-Feature Integrations)
# ============================================================================

def test_tier3_f2_f3_f8_large_panel_pipeline(tmp_path: Path) -> None:
    """Tier 3 (F2 x F3 x F8): 4,709-row x 278-city synthetic DID panel with unit delta + FWL 2-way FE verification."""
    rows = []
    for c in range(1, 279):
        for yr in range(2003, 2020):
            if len(rows) >= 4709:
                break
            treated = 1 if c <= 140 else 0
            post = 1 if treated and yr >= 2012 else 0
            time_val = 2012.0 if treated else np.nan
            rows.append({
                "city": c,
                "year": yr,
                "did": post,
                "time": time_val,
                "y": 10.0 + 0.5 * post + (c % 9) * 0.2 + ((yr * 7 + c * 3) % 5) * 0.05,
                "x": float(np.sin(c * 0.37 + yr * 0.53) + (c % 7) * 0.2),
            })
    ws_root, managed, run_id = _make_managed_workspace(tmp_path)
    csv_path = managed / "inputs" / "did_4709.csv"
    pd.DataFrame(rows).to_csv(csv_path, index=False)

    prof = profile_table(csv_path, cache=False)
    assert prof["table"]["rows"] == 4709 and prof["table"]["columns"] == 6

    manifest = _write_manifest(ws_root, managed, run_id, {"a": csv_path})
    plan = {
        "version": 1,
        "reads": [{"name": "a", "inputName": "did_4709.csv"}],
        "steps": [
            {"kind": "filter", "input": "a", "output": "f1", "predicates": [{"column": "year", "op": "ge", "value": 2003}], "match": "all", "missing": "exclude"},
            {"kind": "unit", "input": "f1", "output": "clean", "column": "y", "factor": 0.01, "from": "元", "to": "百元"},
        ],
        "data": "clean",
        "model": {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": None, "vcov": "CRV1", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "none", "collin_tol": 1e-10},
    }
    prepared, preview = prepare_managed_data_with_preview(manifest, plan)
    assert prepared is not None and len(prepared["data"]) == 4709 and preview["status"] == "ready"
    assert preview["final"]["statistics"]["units"] == {"status": "changed", "count": 4709, "keys": ["y"]}

    frame = prepared["data"].copy()
    bundle = _fit_feols_bundle(
        frame,
        explanatory=["did", "x"],
        fixed_effects=["city", "year"],
        cluster_by=["city"],
        vcov="CRV1",
        ssc={"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"},
        components=prepared["components"],
    )
    rep = _verify_frame(*bundle, verification_id=VID, checks=("row_permutation", "entity_relabel"))
    assert rep["executionOutcome"] == "completed"
    assert rep["diagnostics"][0]["status"] == "matched"
    assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference", "invariant"))


def test_tier3_f2_f4_sentinel_and_duplicate_key_quality_gate(tmp_path: Path) -> None:
    """Tier 3 (F2 x F4): profile_table detects sentinel codes while quality gate blocks duplicate entity-time keys."""
    csv_path = tmp_path / "f2_f4_bad.csv"
    df = pd.DataFrame({
        "unit": [1, 1, 2, 2],
        "year": [2020, 2020, 2020, 2021],
        "y": [10.0, -9999.0, 12.0, 14.0],
        "x": [1.0, 2.0, 3.0, 4.0],
    })
    df.to_csv(csv_path, index=False)
    prof = profile_table(csv_path, cache=False)
    assert any(s["code"] == "numeric_sentinel_codes" and s["column"] == "y" for s in prof["suspicions"])
    gate = evaluate_quality_gate(df, model_columns=["y", "x", "unit", "year"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
    assert gate["blocked"] is True
    assert any(c["code"] == "key_uniqueness" and c["status"] == "blocked" for c in gate["checks"])
    with pytest.raises(EngineError) as caught:
        enforce_quality_gate(df, model_columns=["y", "x", "unit", "year"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
    assert caught.value.field == "qualityGate"


def test_tier3_f3_f4_cleaning_primitives_unlock_quality_gate(tmp_path: Path) -> None:
    """Tier 3 (F3 x F4): coerce_numeric + deduplicate + dropna turns blocked data into a passed Quality Gate."""
    ws_root, managed, run_id = _make_managed_workspace(tmp_path)
    p1 = managed / "inputs" / "dirty_panel.csv"
    p1.write_text('unit,year,y,x\n1,2020,"1,000.5",2.0\n1,2020,"1,000.5",2.0\n2,2020,bad,3.0\n2,2021,40.0,4.0\n3,2020,50.0,5.0\n3,2021,60.0,6.0\n', encoding="utf-8")
    raw_df = pd.read_csv(p1)
    blocked_gate = evaluate_quality_gate(raw_df, model_columns=["y", "x"], numeric_columns=["y", "x"], key_columns=["unit", "year"])
    assert blocked_gate["blocked"] is True
    assert {c["code"] for c in blocked_gate["checks"] if c["status"] == "blocked"} >= {"model_columns_valid", "key_uniqueness"}

    manifest = _write_manifest(ws_root, managed, run_id, {"a": p1})
    plan = {
        "version": 1,
        "reads": [{"name": "a", "inputName": "dirty_panel.csv"}],
        "steps": [
            {"kind": "coerce_numeric", "input": "a", "output": "s1", "columns": ["y"], "on_error": "null", "strip_commas": True},
            {"kind": "deduplicate", "input": "s1", "output": "s2", "subset": ["unit", "year"], "keep": "first", "missing": "preserve", "order_by": []},
            {"kind": "dropna", "input": "s2", "output": "clean", "subset": ["y", "x"], "how": "any"},
        ],
        "data": "clean",
        "model": {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": None, "vcov": "HC1", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": False, "G_df": "min"}, "fixef_rm": "none", "collin_tol": 1e-10},
    }
    prepared, preview = prepare_managed_data_with_preview(manifest, plan)
    assert prepared is not None and preview["status"] == "ready"
    passed_gate = enforce_quality_gate(
        prepared["data"],
        model_columns=["y", "x"],
        numeric_columns=["y", "x"],
        key_columns=["unit", "year"],
        start_rows=len(raw_df),
        loss_threshold=0.5,
    )
    assert passed_gate["status"] == "passed" and passed_gate["blocked"] is False


# ============================================================================
# Tier 4 (Real-World Empirical Scenarios)
# ============================================================================

def test_tier4_empirical_1_municipal_did_4709_panel_pipeline(tmp_path: Path) -> None:
    """Tier 4 Empirical 1: 4,709-row municipal DID pipeline (plus read-only temp-copy data/did.xlsx if present)."""
    data_files = [p for p in [REPO_DATA_DIR / "did.xlsx", REPO_DATA_DIR / "gf.xlsx", REPO_DATA_DIR / "test_datasets.xlsx"] if p.exists()]
    before_hashes = {p.name: _sha256(p) for p in data_files}

    ws_root, managed, run_id = _make_managed_workspace(tmp_path)
    did_xlsx = REPO_DATA_DIR / "did.xlsx"
    if did_xlsx.exists():
        copy_xlsx = managed / "inputs" / "did.xlsx"
        shutil.copy2(did_xlsx, copy_xlsx)
        xlsx_sha = _sha256(copy_xlsx)
        read_conf = {
            "sha256": xlsx_sha,
            "sheet": "Data_可读",
            "headerRows": 1,
            "nameRow": 1,
            "namesMode": "row",
            "footerRows": 0,
            "textColumns": [],
            "textColumnIndexes": [],
            "confirmedBy": "user",
        }
        meta_dir = managed / "inputs" / ".ks-meta"
        meta_dir.mkdir(parents=True, exist_ok=True)
        read_conf_path = meta_dir / "did.xlsx.read.json"
        read_conf_path.write_text(json.dumps(read_conf), encoding="utf-8")

        prof = profile_table(copy_xlsx, read_options={"sheet": "Data_可读", "header_rows": 1, "name_row": 1, "names_mode": "row", "footer_rows": 0}, cache=False)
        assert prof["table"]["rows"] == 4709
        manifest = _write_manifest(ws_root, managed, run_id, {"a": copy_xlsx}, confirmations={"did.xlsx": read_conf_path})
        plan = {
            "version": 1,
            "reads": [{"name": "a", "inputName": "did.xlsx"}],
            "steps": [{"kind": "dropna", "input": "a", "output": "clean", "subset": ["经济发展水平", "did", "人口规模", "地区", "year"], "how": "any"}],
            "data": "clean",
            "model": {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": None, "vcov": "CRV1", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "none", "collin_tol": 1e-10},
        }
        prepared, preview = prepare_managed_data_with_preview(manifest, plan)
        assert prepared is not None and preview["status"] == "ready", preview.get("error")
        gate = enforce_quality_gate(
            prepared["data"],
            model_columns=["经济发展水平", "did", "人口规模", "地区", "year"],
            numeric_columns=["经济发展水平", "did", "人口规模"],
            key_columns=["地区", "year"],
        )
        assert gate["status"] == "passed"
        frame = prepared["data"].copy()
        bundle = _fit_feols_bundle(
            frame,
            dependent="经济发展水平",
            explanatory=["did", "人口规模"],
            fixed_effects=["地区", "year"],
            cluster_by=["地区"],
            vcov="CRV1",
            ssc={"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"},
            components=prepared["components"],
        )
        rep = _verify_frame(*bundle, verification_id=VID, checks=("row_permutation",))
        assert rep["executionOutcome"] == "completed"
        assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference"))
    else:
        rng = np.random.default_rng(20261212)
        rows = []
        for c in range(1, 279):
            for yr in range(2003, 2020):
                if len(rows) >= 4709:
                    break
                treated = 1 if c <= 140 else 0
                post = 1 if treated and yr >= 2012 else 0
                pop = 5.0 + (yr - 2003) * 0.05 + ((c * 7 + yr) % 11) * 0.08 + float(rng.normal(0.0, 0.15))
                y_val = 10.0 + 0.5 * post + 0.3 * pop + (c % 9) * 0.2 + float(rng.normal(0.0, 0.25))
                rows.append({"地区": f"city_{c}", "year": yr, "did": post, "经济发展水平": y_val, "人口规模": pop})
        csv_path = managed / "inputs" / "did_4709.csv"
        pd.DataFrame(rows).to_csv(csv_path, index=False)
        prof = profile_table(csv_path, cache=False)
        assert prof["table"]["rows"] == 4709
        manifest = _write_manifest(ws_root, managed, run_id, {"a": csv_path})
        plan = {
            "version": 1,
            "reads": [{"name": "a", "inputName": "did_4709.csv"}],
            "steps": [{"kind": "dropna", "input": "a", "output": "clean", "subset": ["经济发展水平", "did", "人口规模", "地区", "year"], "how": "any"}],
            "data": "clean",
            "model": {"engine": "pyfixest.feols@0.60.0", "intercept": True, "weights": None, "vcov": "CRV1", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}, "fixef_rm": "none", "collin_tol": 1e-10},
        }
        prepared, preview = prepare_managed_data_with_preview(manifest, plan)
        assert prepared is not None and preview["status"] == "ready", preview.get("error")
        frame = prepared["data"].copy()
        bundle = _fit_feols_bundle(
            frame,
            dependent="经济发展水平",
            explanatory=["did", "人口规模"],
            fixed_effects=["地区", "year"],
            cluster_by=["地区"],
            vcov="CRV1",
            ssc={"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"},
            components=prepared["components"],
        )
        rep = _verify_frame(*bundle, verification_id=VID, checks=("row_permutation",))
        assert rep["executionOutcome"] == "completed"
        assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference"))

    for p in data_files:
        assert _sha256(p) == before_hashes[p.name]


def test_tier4_empirical_2_card1995_iv_pipeline(tmp_path: Path) -> None:
    """Tier 4 Empirical 2: Card (1995) proximity IV -> quality gate -> iv_test -> verify_oracle."""
    oracles = _load_oracles()
    src = FIXTURES_DIR / "card1995.csv"
    frame = pd.read_csv(src)
    prof = profile_table(src, cache=False)
    assert prof["table"]["rows"] == 3010
    gate = enforce_quality_gate(
        frame,
        model_columns=["lwage", "educ", "nearc4", "exper", "expersq", "black", "south", "smsa"],
        numeric_columns=["lwage", "educ", "nearc4", "exper", "expersq", "black", "south", "smsa"],
    )
    assert gate["status"] == "passed"
    spec = {
        "dependentVar": "lwage",
        "treatmentVar": "educ",
        "covariates": ["exper", "expersq", "black", "south", "smsa"],
        "instrumentVars": ["nearc4"],
        "covariance": "robust",
    }
    res = handle_request({
        "protocol_version": 1,
        "request_id": "t4-card1995",
        "operation": "execute",
        "payload": {"method_id": "iv_test", "data_path": str(src), "output_dir": str(tmp_path / "iv"), "arguments": spec},
    })
    assert res["ok"], res.get("error")
    result_raw = Path(res["result"]["payload"]["resultPath"]).read_bytes()
    source_meta, sample_proof = _oracle_meta(frame, result_raw, spec)
    rep = oracles.verify_oracle(
        method="iv_test",
        frame=frame,
        spec=spec,
        result_raw=result_raw,
        verification_id=VID,
        source_meta=source_meta,
        sample_proof=sample_proof,
        checks=("row_permutation",),
    )
    assert rep["executionOutcome"] == "completed"
    assert next(i for i in rep["items"] if i["name"] == "first_stage_stat")["status"] == "matched"
    assert any(d["name"] == "weak_instrument" and d["status"] == "matched" for d in rep["diagnostics"])


def test_tier4_empirical_3_mpdta_did2s_pipeline(tmp_path: Path) -> None:
    """Tier 4 Empirical 3: Callaway-Sant'Anna mpdta staggered DID2S -> quality gate -> did2s -> verify_oracle."""
    oracles = _load_oracles()
    src = FIXTURES_DIR / "mpdta_did.csv"
    frame = pd.read_csv(src)
    prof = profile_table(src, cache=False)
    assert prof["table"]["rows"] == 2500
    gate = enforce_quality_gate(
        frame,
        model_columns=["lemp", "did2s_treated", "countyreal", "year"],
        numeric_columns=["lemp", "did2s_treated"],
        key_columns=["countyreal", "year"],
    )
    assert gate["status"] == "passed"
    spec = {
        "dependentVar": "lemp",
        "treatmentVar": "did2s_treated",
        "entityVar": "countyreal",
        "timeVar": "year",
        "relativeTimeVar": "event_time",
        "clusterVar": "countyreal",
        "covariates": [],
        "referencePeriod": -1.0,
    }
    res = handle_request({
        "protocol_version": 1,
        "request_id": "t4-mpdta",
        "operation": "execute",
        "payload": {"method_id": "did2s", "data_path": str(src), "output_dir": str(tmp_path / "did2s"), "arguments": spec},
    })
    assert res["ok"], res.get("error")
    result_raw = Path(res["result"]["payload"]["resultPath"]).read_bytes()
    source_meta, sample_proof = _oracle_meta(frame, result_raw, spec)
    rep = oracles.verify_oracle(
        method="did2s",
        frame=frame,
        spec=spec,
        result_raw=result_raw,
        verification_id=VID,
        source_meta=source_meta,
        sample_proof=sample_proof,
        checks=("row_permutation", "entity_relabel"),
    )
    assert rep["executionOutcome"] == "completed"
    assert any(d["name"] == "pretrend_wald" and d["status"] == "matched" for d in rep["diagnostics"])
    assert all(i["status"] == "matched" for i in rep["items"] if i["scope"] == "coefficient")


def test_tier4_empirical_4_rdrobust_senate_rdd_pipeline(tmp_path: Path) -> None:
    """Tier 4 Empirical 4: Senate RDD -> quality gate -> rdd_sharp -> verify_oracle."""
    oracles = _load_oracles()
    raw_df = pd.read_csv(FIXTURES_DIR / "rdrobust_senate.csv").dropna(subset=["vote", "margin"]).reset_index(drop=True)
    clean_path = tmp_path / "rdrobust_clean.csv"
    raw_df.to_csv(clean_path, index=False)
    prof = profile_table(clean_path, cache=False)
    assert prof["table"]["rows"] == 1297
    gate = enforce_quality_gate(raw_df, model_columns=["vote", "margin"], numeric_columns=["vote", "margin"])
    assert gate["status"] == "passed"
    spec = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0}
    res = handle_request({
        "protocol_version": 1,
        "request_id": "t4-rdd",
        "operation": "execute",
        "payload": {"method_id": "rdd_sharp", "data_path": str(clean_path), "output_dir": str(tmp_path / "rdd"), "arguments": spec},
    })
    assert res["ok"], res.get("error")
    result_raw = Path(res["result"]["payload"]["resultPath"]).read_bytes()
    source_meta, sample_proof = _oracle_meta(raw_df, result_raw, spec)
    rep = oracles.verify_oracle(
        method="rdd_sharp",
        frame=raw_df,
        spec=spec,
        result_raw=result_raw,
        verification_id=VID,
        source_meta=source_meta,
        sample_proof=sample_proof,
        checks=("row_permutation",),
    )
    assert rep["executionOutcome"] == "completed"
    assert next(i for i in rep["items"] if i["name"] == "coefficient:conventional")["status"] == "matched"
    assert any(d["name"] == "rdd_density_continuity" and d["status"] == "matched" for d in rep["diagnostics"])


def test_tier4_empirical_5_lalonde_nsw_psm_pipeline(tmp_path: Path) -> None:
    """Tier 4 Empirical 5: LaLonde NSW PSM -> quality gate -> psm_matching -> verify_oracle."""
    oracles = _load_oracles()
    src = FIXTURES_DIR / "nsw_dw_analysis.csv"
    frame = pd.read_csv(src)
    prof = profile_table(src, cache=False)
    assert prof["table"]["rows"] == 445
    covs = ["age", "age_squared", "education", "black", "hispanic", "nodegree"]
    gate = enforce_quality_gate(frame, model_columns=["re78", "treat", *covs], numeric_columns=["re78", "treat", *covs], key_columns=["unit_id"])
    assert gate["status"] == "passed"
    spec = {
        "dependentVar": "re78",
        "treatmentVar": "treat",
        "analysisUnitVar": "unit_id",
        "preTreatmentAggregation": "not_applicable",
        "covariates": covs,
    }
    res = handle_request({
        "protocol_version": 1,
        "request_id": "t4-psm",
        "operation": "execute",
        "payload": {"method_id": "psm_matching", "data_path": str(src), "output_dir": str(tmp_path / "psm"), "arguments": spec},
    })
    assert res["ok"], res.get("error")
    result_raw = Path(res["result"]["payload"]["resultPath"]).read_bytes()
    source_meta, sample_proof = _oracle_meta(frame, result_raw, spec)
    rep = oracles.verify_oracle(
        method="psm_matching",
        frame=frame,
        spec=spec,
        result_raw=result_raw,
        verification_id=VID,
        source_meta=source_meta,
        sample_proof=sample_proof,
        checks=("row_permutation",),
    )
    assert rep["executionOutcome"] == "completed"
    assert next(i for i in rep["items"] if i["name"] == "att")["status"] == "matched"
    assert next(d for d in rep["diagnostics"] if d["name"] == "psm_balance_smd")["status"] == "matched"
