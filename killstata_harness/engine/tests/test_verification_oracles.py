"""Tests for independent runtime statistical oracles, oracle sample codec, and oracle CLI."""
from __future__ import annotations

import ast
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4
import warnings

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.protocol import handle_request
from killstata_econometrics_engine.research_fit import fit_statsmodels_ols
from killstata_econometrics_engine.research_identity import make_read_identity
from killstata_econometrics_engine.save_result import save_result
from killstata_econometrics_engine.verification_oracles import (
    ORACLE_POLICY_HASHES,
    verify_oracle,
)
from killstata_econometrics_engine.verification_sample import (
    freeze_oracle_sample,
    read_oracle_sample,
)

ENGINE = Path(__file__).resolve().parents[1]
FIXTURES = ENGINE / "tests/fixtures"
ORACLE_SRC = ENGINE / "src/killstata_econometrics_engine/verification_oracles.py"
CLI = ENGINE / "src/killstata_econometrics_engine/verification_cli.py"
READY = "KILLSTATA_VERIFICATION_READY"


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _write_ro(path: Path, raw: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        path.chmod(0o644)
    path.write_bytes(raw)
    path.chmod(0o444)


def _doc(val) -> bytes:
    return (json.dumps(val, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode()


def _inventory(root: Path) -> dict:
    names = sorted(["pyproject.toml", "requirements.lock", *[p.relative_to(root).as_posix() for p in (root / "src").rglob("*.py")]])
    files = [{"path": name, "sha256": _sha((root / name).read_bytes()), "bytes": (root / name).stat().st_size} for name in names]
    raw = json.dumps(files, ensure_ascii=False, separators=(",", ":")).encode()
    return {"digest": _sha(b"KillStata.managed-code.v1\0" + raw), "files": files}


def _execute(method_id: str, data_path: Path, arguments: dict, output_dir: Path) -> dict:
    res = handle_request({
        "protocol_version": 1,
        "request_id": f"oracle-test-{method_id}",
        "operation": "execute",
        "payload": {
            "method_id": method_id,
            "data_path": str(data_path),
            "output_dir": str(output_dir),
            "arguments": arguments,
        },
    })
    if not res["ok"]:
        raise AssertionError(res["error"])
    return res["result"]["payload"]


def _meta_and_proof(frame: pd.DataFrame, method: str, spec: dict, result_raw: bytes, input_sha: str):
    vid = str(uuid4())
    source_init = {
        "workspaceId": str(uuid4()),
        "threadId": str(uuid4()),
        "runId": str(uuid4()),
        "specId": "1" * 16,
        "inputSHA256": input_sha,
    }
    sample_raw = freeze_oracle_sample(frame, method=method, spec=spec, result_raw=result_raw, source_meta=source_init)
    decoded_frame, packet = read_oracle_sample(sample_raw, result_raw, expected_sha256=_sha(sample_raw))
    proof = packet["sampleProof"]
    source_meta = {**packet["source"]}
    proof_summary = {
        "physicalCount": proof["rows"],
        "statisticalNobs": proof["rows"],
        "orderedHash": proof["lineage"]["ordered_hash"],
        "setHash": proof["lineage"]["set_hash"],
        "matrixHash": proof["contentHash"],
    }
    return vid, decoded_frame, source_meta, proof_summary, sample_raw


class VerificationOracleTests(unittest.TestCase):
    def test_zero_forbidden_target_imports_and_isolated_sys_modules(self):
        tree = ast.parse(ORACLE_SRC.read_text(encoding="utf-8"))
        forbidden = {"pyfixest", "linearmodels", "rdrobust", "did2s", "econometric_algorithm", "patsy"}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotIn(alias.name.split(".")[0], forbidden)
            elif isinstance(node, ast.ImportFrom):
                mod = (node.module or "").split(".")[0]
                self.assertNotIn(mod, forbidden)

        # Verify in clean subprocesses that free_ols and psm_matching never import statsmodels
        env = os.environ.copy()
        env["PYTHONPATH"] = str(ENGINE / "src")
        for check_snippet in (
            "import sys, pandas as pd, numpy as np; "
            "from killstata_econometrics_engine.verification_oracles import verify_psm_matching; "
            "rng=np.random.default_rng(1); n=40; x=rng.normal(size=n); t=np.array([0]*20+[1]*20); y=1.5*t+x+rng.normal(scale=0.1,size=n); "
            "df=pd.DataFrame({'y':y,'t':t,'x':x}); "
            "verify_psm_matching(df, {'dependentVar':'y','treatmentVar':'t','covariates':['x']}, {'rowsUsed':n,'treatedCount':20,'controlCount':20,'matchedTreatedCount':20,'unmatchedTreatedCount':0,'reusedControlCount':1,'att':1.5,'caliper':0.5,'maxMatchDistance':0.1,'preMatchMaxAbsSmd':0.1,'postMatchMaxAbsSmd':0.05,'postMatchSmd':{'x':0.05}}, verification_id='11111111-1111-4111-8111-111111111111', source_meta={'workspaceId':'11111111-1111-4111-8111-111111111111','threadId':'11111111-1111-4111-8111-111111111111','runId':'11111111-1111-4111-8111-111111111111','specId':'1'*16,'inputSHA256':'a'*64,'resultSHA256':'b'*64,'specSHA256':'c'*64}, sample_proof={'physicalCount':n,'statisticalNobs':n,'orderedHash':'d'*64,'setHash':'e'*64,'matrixHash':'f'*64}); "
            "assert 'statsmodels' not in sys.modules and 'pyfixest' not in sys.modules and 'linearmodels' not in sys.modules",
            "import sys, json, pandas as pd, numpy as np; "
            "from killstata_econometrics_engine.verification_oracles import verify_free_ols; "
            "n=20; x=np.arange(n, dtype=float); y=1.0+2.0*x; df=pd.DataFrame({'y':y,'x':x}); "
            "rec={'schema_version':2,'library':'statsmodels','library_version':'0.15.0','model_class':'OLS','spec':'y ~ x','dependent':'y','label':None,'coefficients':{'names':['Intercept','x'],'estimate':[1.0,2.0],'std_error':[0.0,0.0],'t':[None,None],'p':[None,None],'ci_low':[1.0,2.0],'ci_high':[1.0,2.0]},'vcov':{'names':['Intercept','x'],'matrix':[[0.0,0.0],[0.0,0.0]],'type':'nonrobust','detail':None},'nobs':n,'df':{'resid':18.0,'model':1.0},'fixed_effects':[],'clusters':{'variables':[],'counts':{},'note':'非聚类标准误'},'sample':{'nobs':n,'used_rows':n,'mask':None,'mask_note':None,'index':None},'r2':1.0,'r2_within':None,'environment':{'python':'3.12.13'},'identity':{'run_id':None,'spec_id':None,'spec_revision':None,'inputs':[],'code_sha256':None},'analysis_sample':{'count':n,'identity_columns':[],'ordered_hash':None,'set_hash':None,'source_refs':[],'derivation_refs':[],'alignment':'unknown','reason':'test'},'inference':{'distribution':'t','df':18.0,'ci_level':0.95,'small_sample':{'use_correction':None,'adjust_df':None},'library_config':{'cov_type':'nonrobust','use_t':True}},'evidence':{'':{'source':'unknown','reason':'test'}}}; "
            "verify_free_ols(df, {'dependent':'y'}, json.dumps(rec).encode(), verification_id='11111111-1111-4111-8111-111111111111', source_meta={'workspaceId':'11111111-1111-4111-8111-111111111111','threadId':'11111111-1111-4111-8111-111111111111','runId':'11111111-1111-4111-8111-111111111111','specId':'1'*16,'inputSHA256':'a'*64,'resultSHA256':'b'*64,'specSHA256':'c'*64}, sample_proof={'physicalCount':n,'statisticalNobs':n,'orderedHash':'d'*64,'setHash':'e'*64,'matrixHash':'f'*64}); "
            "assert 'statsmodels' not in sys.modules and 'pyfixest' not in sys.modules and 'linearmodels' not in sys.modules",
        ):
            proc = subprocess.run([sys.executable, "-P", "-c", check_snippet], env=env, capture_output=True, text=True, timeout=45)
            self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_did_static_parity_and_convention_guard(self):
        rng = np.random.default_rng(7)
        n = 80
        g = np.repeat([0, 1], n // 2)
        p = np.tile([0, 1], n // 2)
        x = rng.normal(size=n)
        y = 1.0 + 0.5 * g + 0.8 * p + 2.3 * (g * p) + 0.4 * x + rng.normal(scale=0.3, size=n)
        df = pd.DataFrame({"y": y, "g": g, "p": p, "x": x})
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "did.csv"
            df.to_csv(csv_path, index=False)
            for cov in ("iid", "HC1", "HC2"):
                spec = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": ["x"], "covariance": cov}
                obs = _execute("did_static", csv_path, spec, Path(tmp) / cov)
                res_raw = Path(obs["resultPath"]).read_bytes()
                vid, dec, s_meta, proof, _ = _meta_and_proof(df, "did_static", spec, res_raw, _sha(csv_path.read_bytes()))
                report = verify_oracle(method="did_static", frame=dec, spec=spec, result_raw=res_raw, verification_id=vid, source_meta=s_meta, sample_proof=proof, checks=("row_permutation", "irrelevant_column", "ols_scale"))
                self.assertEqual(report["executionOutcome"], "completed")
                self.assertEqual(report["oracle"]["id"], "builtin-did-static-v1")
                self.assertTrue(all(i["status"] == "matched" for i in report["items"] if i["scope"] in ("identity", "coefficient")))
                inv = {i["name"]: i for i in report["items"] if i["scope"] == "invariant"}
                self.assertEqual(inv["row_permutation"]["status"], "matched")
                self.assertIs(inv["row_permutation"]["observed"], True)
                self.assertEqual(inv["irrelevant_column"]["status"], "matched")
                self.assertIs(inv["irrelevant_column"]["observed"], True)
                self.assertEqual(inv["ols_scale"]["status"], "not_applicable")
                if cov in ("iid", "HC1"):
                    self.assertTrue(all(i["status"] == "matched" for i in report["items"] if i["scope"] == "inference"))
                else:
                    self.assertTrue(any(i["status"] == "not_comparable" for i in report["items"] if i["scope"] == "inference"))
                pre = next(d for d in report["diagnostics"] if d["name"] == "pretrend_check")
                self.assertEqual(pre["status"], "not_applicable")

    def test_did2s_mpdta_parity_pretrend_and_falsification(self):
        csv_path = FIXTURES / "mpdta_did.csv"
        df = pd.read_csv(csv_path)
        spec = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": [], "referencePeriod": -1.0,
        }
        with tempfile.TemporaryDirectory() as tmp:
            obs = _execute("did2s", csv_path, spec, Path(tmp))
            res_raw = Path(obs["resultPath"]).read_bytes()
            vid, dec, s_meta, proof, _ = _meta_and_proof(df, "did2s", spec, res_raw, _sha(csv_path.read_bytes()))
            dec_before = dec.copy(deep=True)
            report = verify_oracle(method="did2s", frame=dec, spec=spec, result_raw=res_raw, verification_id=vid, source_meta=s_meta, sample_proof=proof, checks=("row_permutation", "entity_relabel", "irrelevant_column", "ols_scale"))
            pd.testing.assert_frame_equal(dec, dec_before, check_exact=True)
            self.assertEqual(report["executionOutcome"], "completed")
            for item in report["items"]:
                if item["scope"] in ("identity", "coefficient") or item["name"].startswith("std_error:") or (item["name"].startswith("t:") and "-inf" not in item["name"]):
                    self.assertEqual(item["status"], "matched", item)
                elif item["name"] in ("t:event_time::-inf", "p:event_time::-inf"):
                    self.assertEqual(item["status"], "not_comparable", item)
            inv = {i["name"]: i for i in report["items"] if i["scope"] == "invariant"}
            for name in ("row_permutation", "entity_relabel", "irrelevant_column"):
                self.assertEqual(inv[name]["status"], "matched", inv[name])
                self.assertIs(inv[name]["observed"], True)
            self.assertEqual(inv["ols_scale"]["status"], "not_applicable")
            pre = next(d for d in report["diagnostics"] if d["name"] == "pretrend_wald")
            self.assertEqual(pre["status"], "matched")
            self.assertEqual(pre["df"], 3.0)  # -4, -3, -2 (excluding -inf and ref=-1)
            self.assertIsNotNone(pre["p"])

            # Perturbed estimate must fail as different
            bad = json.loads(res_raw)
            bad["primary"]["estimate"] += 0.05
            bad_raw = _doc(bad)
            _, _, s_meta2, proof2, _ = _meta_and_proof(df, "did2s", spec, bad_raw, _sha(csv_path.read_bytes()))
            rep_bad = verify_oracle(method="did2s", frame=dec, spec=spec, result_raw=bad_raw, verification_id=vid, source_meta=s_meta2, sample_proof=proof2)
            att_item = next(i for i in rep_bad["items"] if i["name"] == "coefficient:att_event_0")
            self.assertEqual(att_item["status"], "different")

    def test_iv_2sls_and_iv_test_card1995_parity(self):
        csv_path = FIXTURES / "card1995.csv"
        df = pd.read_csv(csv_path)
        with tempfile.TemporaryDirectory() as tmp:
            for cov_type in ("robust", "unadjusted"):
                for instrs in (["nearc4"], ["nearc4", "nearc2"]):
                    sub_cols = ["lwage", "educ", "exper", "expersq", "black", "south", "smsa", *instrs]
                    sub_df = df[sub_cols].dropna().reset_index(drop=True)
                    spec = {
                        "dependentVar": "lwage", "treatmentVar": "educ",
                        "covariates": ["exper", "expersq", "black", "south", "smsa"],
                        "instrumentVars": instrs, "covariance": cov_type,
                    }
                    obs_2sls = _execute("iv_2sls", csv_path, {**spec, "instrumentJustification": "college proximity instrument"}, Path(tmp) / f"2sls_{cov_type}_{len(instrs)}")
                    raw_2sls = Path(obs_2sls["resultPath"]).read_bytes()
                    vid, dec, s_meta, proof, _ = _meta_and_proof(sub_df, "iv_2sls", spec, raw_2sls, _sha(csv_path.read_bytes()))
                    rep = verify_oracle(method="iv_2sls", frame=dec, spec=spec, result_raw=raw_2sls, verification_id=vid, source_meta=s_meta, sample_proof=proof, checks=("row_permutation", "irrelevant_column", "ols_scale", "entity_relabel"))
                    self.assertTrue(all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference")), (cov_type, instrs, rep["items"]))
                    inv = {i["name"]: i for i in rep["items"] if i["scope"] == "invariant"}
                    for name in ("row_permutation", "irrelevant_column", "ols_scale"):
                        self.assertEqual(inv[name]["status"], "matched", (cov_type, instrs, inv[name]))
                    self.assertEqual(inv["entity_relabel"]["status"], "not_applicable")

                    obs_test = _execute("iv_test", csv_path, spec, Path(tmp) / f"test_{cov_type}_{len(instrs)}")
                    raw_test = Path(obs_test["resultPath"]).read_bytes()
                    vid_t, dec_t, s_meta_t, proof_t, _ = _meta_and_proof(sub_df, "iv_test", spec, raw_test, _sha(csv_path.read_bytes()))
                    rep_t = verify_oracle(method="iv_test", frame=dec_t, spec=spec, result_raw=raw_test, verification_id=vid_t, source_meta=s_meta_t, sample_proof=proof_t, checks=("row_permutation", "ols_scale"))
                    for item in rep_t["items"]:
                        if len(instrs) == 1 and item["name"] == "overid_sargan_stat":
                            self.assertEqual(item["status"], "not_applicable")
                        else:
                            self.assertEqual(item["status"], "matched", (cov_type, instrs, item))

    def test_rdd_sharp_senate_parity_and_diagnostics(self):
        df = pd.read_csv(FIXTURES / "rdrobust_senate.csv").dropna(subset=["vote", "margin"]).reset_index(drop=True)
        with tempfile.TemporaryDirectory() as tmp:
            clean_csv = Path(tmp) / "senate_clean.csv"
            df.to_csv(clean_csv, index=False)
            spec = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0, "covariates": []}
            obs = _execute("rdd_sharp", clean_csv, spec, Path(tmp) / "out")
            res_raw = Path(obs["resultPath"]).read_bytes()
            vid, dec, s_meta, proof, _ = _meta_and_proof(df, "rdd_sharp", spec, res_raw, _sha(clean_csv.read_bytes()))
            rep = verify_oracle(method="rdd_sharp", frame=dec, spec=spec, result_raw=res_raw, verification_id=vid, source_meta=s_meta, sample_proof=proof, checks=("row_permutation", "irrelevant_column"))
            items = {i["name"]: i for i in rep["items"]}
            self.assertEqual(items["physical_count"]["status"], "matched")
            self.assertEqual(items["nEffective_left"]["status"], "matched")
            self.assertEqual(items["nEffective_right"]["status"], "matched")
            self.assertEqual(items["coefficient:conventional"]["status"], "matched")
            self.assertEqual(items["std_error:robust"]["status"], "not_comparable")
            self.assertEqual(items["row_permutation"]["status"], "matched")
            self.assertIs(items["row_permutation"]["observed"], True)
            self.assertEqual(items["irrelevant_column"]["status"], "not_applicable")
            diags = {d["name"]: d for d in rep["diagnostics"]}
            self.assertEqual(diags["rdd_ik_bandwidth"]["status"], "matched")
            self.assertEqual(diags["rdd_bandwidth_sensitivity"]["status"], "matched")
            self.assertEqual(diags["rdd_density_continuity"]["status"], "matched")

    def test_psm_matching_nsw_parity_and_smd_rejection(self):
        csv_path = FIXTURES / "nsw_dw_analysis.csv"
        df = pd.read_csv(csv_path)
        covs = ["age", "age_squared", "education", "black", "hispanic", "nodegree"]
        spec = {"dependentVar": "re78", "treatmentVar": "treat", "analysisUnitVar": "unit_id", "preTreatmentAggregation": "not_applicable", "covariates": covs}
        with tempfile.TemporaryDirectory() as tmp:
            obs = _execute("psm_matching", csv_path, spec, Path(tmp))
            res_raw = Path(obs["resultPath"]).read_bytes()
            vid, dec, s_meta, proof, _ = _meta_and_proof(df, "psm_matching", spec, res_raw, _sha(csv_path.read_bytes()))
            rep = verify_oracle(method="psm_matching", frame=dec, spec=spec, result_raw=res_raw, verification_id=vid, source_meta=s_meta, sample_proof=proof, checks=("row_permutation", "irrelevant_column", "ols_scale"))
            self.assertTrue(all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference")), rep["items"])
            inv = {i["name"]: i for i in rep["items"] if i["scope"] == "invariant"}
            self.assertEqual(inv["row_permutation"]["status"], "matched")
            self.assertIs(inv["row_permutation"]["observed"], True)
            self.assertEqual(inv["irrelevant_column"]["status"], "matched")
            self.assertIs(inv["irrelevant_column"]["observed"], True)
            self.assertEqual(inv["ols_scale"]["status"], "not_applicable")
            smd_diag = next(d for d in rep["diagnostics"] if d["name"] == "psm_balance_smd")
            self.assertEqual(smd_diag["status"], "matched")
            self.assertLessEqual(smd_diag["statistic"], 0.10)

            # Full baseline spec should fail post-match SMD balance gate (> 0.10)
            bad_spec = {**spec, "covariates": ["age", "education", "black", "hispanic", "married", "nodegree", "re74", "re75"]}
            fake_obs = {**obs, "att": 0.0}
            fake_raw = _doc(fake_obs)
            vid_b, dec_b, sm_b, pr_b, _ = _meta_and_proof(df, "psm_matching", bad_spec, fake_raw, _sha(csv_path.read_bytes()))
            rep_b = verify_oracle(method="psm_matching", frame=dec_b, spec=bad_spec, result_raw=fake_raw, verification_id=vid_b, source_meta=sm_b, sample_proof=pr_b)
            smd_b = next(d for d in rep_b["diagnostics"] if d["name"] == "psm_balance_smd")
            self.assertEqual(smd_b["status"], "different")
            self.assertGreater(smd_b["statistic"], 0.10)

    def test_free_ols_statsmodels_and_pyfixest_and_formula_guard(self):
        rng = np.random.default_rng(123)
        n = 120
        unit = np.repeat(np.arange(20), 6)
        year = np.tile(np.arange(6), 20)
        x1 = rng.normal(size=n) + 0.3 * unit
        x2 = rng.normal(size=n) - 0.2 * year
        y = 1.7 + 2.4 * x1 - 0.9 * x2 + 0.5 * unit + 0.3 * year + rng.normal(scale=0.4, size=n)
        ident = make_read_identity("a" * 64, {"format": "csv"}, range(1, n + 1))
        df = pd.DataFrame({"y": y, "x1": x1, "x2": x2, "unit": unit, "year": year, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        comps = [("row_id", "tbl", ident["namespace"])]
        with tempfile.TemporaryDirectory() as tmp:
            for idx, cov in enumerate(("nonrobust", "HC0", "HC1", "HC2", "HC3")):
                fit = fit_statsmodels_ols("y ~ x1 + x2", df, components=comps, fit_kwargs={"cov_type": cov})
                out_p = Path(tmp) / f"sm_{idx}.json"
                save_result(fit, out_p, data=df, csv_table=False)
                res_raw = out_p.read_bytes()
                spec = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": []}
                vid, dec, s_meta, proof, _ = _meta_and_proof(df, "free_ols", spec, res_raw, _sha(b"input"))
                dec_before = dec.copy(deep=True)
                rep = verify_oracle(method="free_ols", frame=dec, spec=spec, result_raw=res_raw, verification_id=vid, source_meta=s_meta, sample_proof=proof, checks=("row_permutation", "irrelevant_column", "entity_relabel", "ols_scale"))
                pd.testing.assert_frame_equal(dec, dec_before, check_exact=True)
                self.assertTrue(all(i["status"] == "matched" for i in rep["items"] if i["scope"] in ("identity", "coefficient", "inference")), (cov, rep["items"]))
                inv = {i["name"]: i for i in rep["items"] if i["scope"] == "invariant"}
                for name in ("row_permutation", "irrelevant_column", "ols_scale"):
                    self.assertEqual(inv[name]["status"], "matched", (cov, inv[name]))
                self.assertEqual(inv["entity_relabel"]["status"], "not_applicable")

            # FE + clustered free_ols via pyfixest: entity_relabel matched, ols_scale not_applicable
            import pyfixest as pf
            fe_fit = pf.feols("y ~ x1 + x2 | unit + year", data=df, vcov={"CRV1": "unit"})
            fe_p = Path(tmp) / "pf_fe.json"
            save_result(fe_fit, fe_p, data=df, csv_table=False)
            fe_raw = fe_p.read_bytes()
            fe_spec = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": ["unit", "year"], "clusterBy": ["unit"]}
            vid_fe, dec_fe, sm_fe, pr_fe, _ = _meta_and_proof(df, "free_ols", fe_spec, fe_raw, _sha(b"input"))
            rep_fe = verify_oracle(method="free_ols", frame=dec_fe, spec=fe_spec, result_raw=fe_raw, verification_id=vid_fe, source_meta=sm_fe, sample_proof=pr_fe, checks=("row_permutation", "entity_relabel", "irrelevant_column", "ols_scale"))
            inv_fe = {i["name"]: i for i in rep_fe["items"] if i["scope"] == "invariant"}
            for name in ("row_permutation", "entity_relabel", "irrelevant_column"):
                self.assertEqual(inv_fe[name]["status"], "matched", inv_fe[name])
            self.assertEqual(inv_fe["ols_scale"]["status"], "not_applicable")

            # Derived formula terms without materialized column -> clean not_applicable without eval()
            fit_deriv = fit_statsmodels_ols("y ~ I(x1 ** 2) + x2", df, components=comps)
            deriv_p = Path(tmp) / "deriv.json"
            save_result(fit_deriv, deriv_p, data=df, csv_table=False)
            deriv_raw = deriv_p.read_bytes()
            vid_d, dec_d, sm_d, pr_d, _ = _meta_and_proof(df, "free_ols", {"dependent": "y"}, deriv_raw, _sha(b"input"))
            rep_d = verify_oracle(method="free_ols", frame=dec_d, spec={"dependent": "y"}, result_raw=deriv_raw, verification_id=vid_d, source_meta=sm_d, sample_proof=pr_d)
            self.assertEqual(rep_d["executionOutcome"], "not_applicable")
            self.assertEqual(rep_d["items"][0]["reason"], "free_ols_derived_formula_terms_require_materialized_columns")

            # Missing library_config -> coefficients match, inference not_comparable, ols_scale -> unknown
            rec = json.loads(out_p.read_bytes())
            rec["inference"]["library_config"] = None
            unk_raw = _doc(rec)
            vid_u, dec_u, sm_u, pr_u, _ = _meta_and_proof(df, "free_ols", {"dependent": "y"}, unk_raw, _sha(b"input"))
            rep_u = verify_oracle(method="free_ols", frame=dec_u, spec={"dependent": "y"}, result_raw=unk_raw, verification_id=vid_u, source_meta=sm_u, sample_proof=pr_u, checks=("row_permutation", "ols_scale"))
            self.assertTrue(all(i["status"] == "matched" for i in rep_u["items"] if i["scope"] == "coefficient"))
            self.assertTrue(all(i["status"] == "not_comparable" for i in rep_u["items"] if i["scope"] == "inference"))
            inv_u = {i["name"]: i for i in rep_u["items"] if i["scope"] == "invariant"}
            self.assertEqual(inv_u["row_permutation"]["status"], "matched")
            self.assertEqual(inv_u["ols_scale"]["status"], "unknown")
            self.assertEqual(inv_u["ols_scale"]["reason"], "reference_test_statistics_unavailable")

            # Zero-y / exact-zero-residual OLS: ols_scale must return unknown (never matched!)
            ident_ex = make_read_identity("b" * 64, {"format": "csv"}, range(1, 31))
            df_exact = pd.DataFrame({
                "y": np.zeros(30, dtype=float),
                "x": np.arange(30, dtype=float),
                "row_id": pd.Series(ident_ex["row_ids"], dtype="string"),
            })
            fit_exact = fit_statsmodels_ols("y ~ x", df_exact, components=[("row_id", "tbl", ident_ex["namespace"])])
            exact_p = Path(tmp) / "exact.json"
            save_result(fit_exact, exact_p, data=df_exact, csv_table=False)
            exact_raw = exact_p.read_bytes()
            vid_e, dec_e, sm_e, pr_e, _ = _meta_and_proof(df_exact, "free_ols", {"dependent": "y"}, exact_raw, _sha(b"input"))
            rep_e = verify_oracle(method="free_ols", frame=dec_e, spec={"dependent": "y"}, result_raw=exact_raw, verification_id=vid_e, source_meta=sm_e, sample_proof=pr_e, checks=("row_permutation", "ols_scale"))
            inv_e = {i["name"]: i for i in rep_e["items"] if i["scope"] == "invariant"}
            self.assertEqual(inv_e["row_permutation"]["status"], "matched")
            self.assertEqual(inv_e["ols_scale"]["status"], "unknown")
            self.assertEqual(inv_e["ols_scale"]["reason"], "reference_test_statistics_unavailable")

    def test_oracle_cli_stage_and_anti_toctou_security(self):
        csv_path = FIXTURES / "mpdta_did.csv"
        spec = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": [], "referencePeriod": -1.0,
        }
        cache = ENGINE.parent / ".cache"
        cache.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            obs = _execute("did2s", csv_path, spec, Path(tmp) / "exec")
            res_raw = Path(obs["resultPath"]).read_bytes()
            spec_raw = _doc(spec)
            data_raw = csv_path.read_bytes()

            wid, vid, tid, rid = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
            w = Path(tmp) / wid
            inp = w / "inputs/.ks-verifications" / vid
            job = w / "repro" / f"verification-{vid}"
            job.mkdir(parents=True)
            verifier = inp / "verifier"
            for p in ENGINE.rglob("*"):
                if p.is_file() and ((p.suffix == ".py" and "src" in p.relative_to(ENGINE).parts) or p.name in ("requirements.lock", "pyproject.toml")):
                    _write_ro(verifier / p.relative_to(ENGINE), p.read_bytes())
            _write_ro(inp / "source/data.csv", data_raw)
            _write_ro(inp / "source/result.json", res_raw)
            _write_ro(inp / "source/spec.json", spec_raw)
            req = {
                "schema": "killstata_oracle_verification_request", "version": 1,
                "verificationId": vid, "workspaceId": wid, "threadId": tid, "runId": rid,
                "specId": "1" * 16, "method": "did2s", "checks": ["row_permutation"],
                "source": {
                    "data": {"path": "data.csv", "sha256": _sha(data_raw), "bytes": len(data_raw)},
                    "sample": None,
                    "result": {"path": "result.json", "sha256": _sha(res_raw), "bytes": len(res_raw)},
                    "spec": {"path": "spec.json", "sha256": _sha(spec_raw), "bytes": len(spec_raw)},
                },
                "verifier": _inventory(verifier),
            }
            req_file = inp / "request.json"
            _write_ro(req_file, _doc(req))

            runtime = job / "runtime"
            for d in ("home", "tmp", "mpl", "jit"):
                (runtime / d).mkdir(parents=True, exist_ok=True)
            env = os.environ.copy()
            env.update(
                PYTHONDONTWRITEBYTECODE="1", PYTHONHASHSEED="0",
                PYTHONPATH=str(verifier / "src"),
                HOME=str(runtime / "home"), TMPDIR=str(runtime / "tmp"),
                MPLCONFIGDIR=str(runtime / "mpl"), XDG_CACHE_HOME=str(runtime / "jit"),
            )
            cli = verifier / "src/killstata_econometrics_engine/verification_cli.py"
            proc = subprocess.run([sys.executable, "-P", str(cli), "oracle", "--request", str(req_file)], env=env, capture_output=True, text=True, timeout=60)
            lines = proc.stdout.splitlines()
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            self.assertEqual(len(lines), 2)
            self.assertEqual(lines[0], READY)
            out_meta = json.loads(lines[1])
            self.assertEqual(out_meta["path"], "report.json")
            report_file = job / "report.json"
            self.assertEqual(report_file.lstat().st_mode & 0o777, 0o444)
            report_doc = json.loads(report_file.read_text(encoding="utf-8"))
            self.assertEqual(report_doc["oracle"]["id"], "builtin-did2s-v1")
            self.assertEqual(report_doc["oracle"]["sha256"], ORACLE_POLICY_HASHES["builtin-did2s-v1"])
            self.assertEqual(report_doc["executionOutcome"], "completed")

            # Writable 0o644 source file must fail anti-TOCTOU check
            (job / "report.json").chmod(0o644)
            (job / "report.json").unlink()
            (inp / "source/spec.json").chmod(0o644)
            bad_proc = subprocess.run([sys.executable, "-P", str(cli), "oracle", "--request", str(req_file)], env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(bad_proc.returncode, 2)
            self.assertEqual(json.loads(bad_proc.stdout.splitlines()[1]), {"error": {"code": "VERIFICATION_SOURCE_CHANGED"}})

    def test_oracle_cli_sample_packet_and_mutual_exclusivity(self):
        csv_path = FIXTURES / "mpdta_did.csv"
        df = pd.read_csv(csv_path)
        spec = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": [], "referencePeriod": -1.0,
        }
        cache = ENGINE.parent / ".cache"
        cache.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            obs = _execute("did2s", csv_path, spec, Path(tmp) / "exec")
            res_raw = Path(obs["resultPath"]).read_bytes()
            spec_raw = _doc(spec)
            data_raw = csv_path.read_bytes()

            wid, vid, tid, rid = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
            sample_raw = freeze_oracle_sample(
                df, method="did2s", spec=spec, result_raw=res_raw,
                source_meta={"workspaceId": wid, "threadId": tid, "runId": rid, "specId": "1" * 16, "inputSHA256": _sha(data_raw)},
            )
            _, packet = read_oracle_sample(sample_raw, res_raw, expected_sha256=_sha(sample_raw))

            w = Path(tmp) / wid
            inp = w / "inputs/.ks-verifications" / vid
            job = w / "repro" / f"verification-{vid}"
            job.mkdir(parents=True)
            verifier = inp / "verifier"
            for p in ENGINE.rglob("*"):
                if p.is_file() and ((p.suffix == ".py" and "src" in p.relative_to(ENGINE).parts) or p.name in ("requirements.lock", "pyproject.toml")):
                    _write_ro(verifier / p.relative_to(ENGINE), p.read_bytes())
            _write_ro(inp / "source/sample.json", sample_raw)
            _write_ro(inp / "source/result.json", res_raw)
            _write_ro(inp / "source/spec.json", spec_raw)

            inv_files = _inventory(verifier)
            req_base = {
                "schema": "killstata_oracle_verification_request", "version": 1,
                "verificationId": vid, "workspaceId": wid, "threadId": tid, "runId": rid,
                "specId": "1" * 16, "method": "did2s", "checks": ["row_permutation"],
                "source": {
                    "data": None,
                    "sample": {"path": "sample.json", "sha256": _sha(sample_raw), "bytes": len(sample_raw)},
                    "result": {"path": "result.json", "sha256": _sha(res_raw), "bytes": len(res_raw)},
                    "spec": {"path": "spec.json", "sha256": _sha(spec_raw), "bytes": len(spec_raw)},
                },
                "verifier": inv_files,
            }
            req_file = inp / "request.json"
            _write_ro(req_file, _doc(req_base))

            runtime = job / "runtime"
            for d in ("home", "tmp", "mpl", "jit"):
                (runtime / d).mkdir(parents=True, exist_ok=True)
            env = os.environ.copy()
            env.update(
                PYTHONDONTWRITEBYTECODE="1", PYTHONHASHSEED="0",
                PYTHONPATH=str(verifier / "src"),
                HOME=str(runtime / "home"), TMPDIR=str(runtime / "tmp"),
                MPLCONFIGDIR=str(runtime / "mpl"), XDG_CACHE_HOME=str(runtime / "jit"),
            )
            cli = verifier / "src/killstata_econometrics_engine/verification_cli.py"

            def _run_cli():
                return subprocess.run([sys.executable, "-P", str(cli), "oracle", "--request", str(req_file)], env=env, capture_output=True, text=True, timeout=60)

            def _clear_report():
                rep_p = job / "report.json"
                if rep_p.exists():
                    rep_p.chmod(0o644)
                    rep_p.unlink()

            # Positive: source.sample != null with source.data == null
            proc = _run_cli()
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            report_file = job / "report.json"
            self.assertEqual(report_file.lstat().st_mode & 0o777, 0o444)
            report_doc = json.loads(report_file.read_text(encoding="utf-8"))
            self.assertEqual(report_doc["executionOutcome"], "completed")
            self.assertEqual(report_doc["oracle"]["id"], "builtin-did2s-v1")
            self.assertEqual(report_doc["sampleProof"]["matrixHash"], packet["sampleProof"]["contentHash"])
            self.assertTrue(all(i["status"] == "matched" for i in report_doc["items"] if i["scope"] in ("coefficient", "invariant")))

            # Negative 1: both source.data and source.sample non-null -> VERIFICATION_INVALID_REQUEST
            _clear_report()
            _write_ro(inp / "source/data.csv", data_raw)
            req_both = json.loads(json.dumps(req_base))
            req_both["source"]["data"] = {"path": "data.csv", "sha256": _sha(data_raw), "bytes": len(data_raw)}
            _write_ro(req_file, _doc(req_both))
            p_both = _run_cli()
            self.assertEqual(p_both.returncode, 2)
            self.assertEqual(json.loads(p_both.stdout.splitlines()[1]), {"error": {"code": "VERIFICATION_INVALID_REQUEST"}})

            # Negative 2: both source.data and source.sample null -> VERIFICATION_INVALID_REQUEST
            _clear_report()
            req_none = json.loads(json.dumps(req_base))
            req_none["source"]["sample"] = None
            _write_ro(req_file, _doc(req_none))
            p_none = _run_cli()
            self.assertEqual(p_none.returncode, 2)
            self.assertEqual(json.loads(p_none.stdout.splitlines()[1]), {"error": {"code": "VERIFICATION_INVALID_REQUEST"}})

            # Negative 3: mismatched packet runId -> VERIFICATION_SOURCE_CHANGED
            _clear_report()
            sample_bad_run = freeze_oracle_sample(
                df, method="did2s", spec=spec, result_raw=res_raw,
                source_meta={"workspaceId": wid, "threadId": tid, "runId": str(uuid4()), "specId": "1" * 16, "inputSHA256": _sha(data_raw)},
            )
            _write_ro(inp / "source/sample.json", sample_bad_run)
            req_bad_run = json.loads(json.dumps(req_base))
            req_bad_run["source"]["sample"] = {"path": "sample.json", "sha256": _sha(sample_bad_run), "bytes": len(sample_bad_run)}
            _write_ro(req_file, _doc(req_bad_run))
            p_bad_run = _run_cli()
            self.assertEqual(p_bad_run.returncode, 2)
            self.assertEqual(json.loads(p_bad_run.stdout.splitlines()[1]), {"error": {"code": "VERIFICATION_SOURCE_CHANGED"}})

            # Negative 4: writable sample.json (0o644) -> VERIFICATION_SOURCE_CHANGED
            _clear_report()
            _write_ro(inp / "source/sample.json", sample_raw)
            _write_ro(req_file, _doc(req_base))
            (inp / "source/sample.json").chmod(0o644)
            p_perm = _run_cli()
            self.assertEqual(p_perm.returncode, 2)
            self.assertEqual(json.loads(p_perm.stdout.splitlines()[1]), {"error": {"code": "VERIFICATION_SOURCE_CHANGED"}})

            # Negative 5: tampered sampleProof inside sample.json (with matching SHA in request.json) -> VERIFICATION_FAILED
            _clear_report()
            pkt_tampered = json.loads(sample_raw.decode("utf-8"))
            pkt_tampered["sampleProof"]["contentHash"] = "0" * 64
            tampered_raw = (json.dumps(pkt_tampered, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            _write_ro(inp / "source/sample.json", tampered_raw)
            req_tampered = json.loads(json.dumps(req_base))
            req_tampered["source"]["sample"] = {"path": "sample.json", "sha256": _sha(tampered_raw), "bytes": len(tampered_raw)}
            _write_ro(req_file, _doc(req_tampered))
            p_tampered = _run_cli()
            self.assertEqual(p_tampered.returncode, 2)
            self.assertEqual(json.loads(p_tampered.stdout.splitlines()[1]), {"error": {"code": "VERIFICATION_FAILED"}})

    def test_oracle_invariant_mutant_and_failure_injection(self):
        rng = np.random.default_rng(99)
        n = 60
        x = rng.normal(size=n)
        y = 1.5 + 2.0 * x + rng.normal(scale=0.3, size=n)
        ident_ols = make_read_identity("c" * 64, {"format": "csv"}, range(1, n + 1))
        df_ols = pd.DataFrame({"y": y, "x": x, "row_id": pd.Series(ident_ols["row_ids"], dtype="string")})
        fit = fit_statsmodels_ols("y ~ x", df_ols, components=[("row_id", "tbl", ident_ols["namespace"])])
        with tempfile.TemporaryDirectory() as tmp:
            ols_p = Path(tmp) / "ols.json"
            save_result(fit, ols_p, data=df_ols, csv_table=False)
            ols_raw = ols_p.read_bytes()
            spec_ols = {"dependent": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}
            vid, dec, sm_meta, proof, _ = _meta_and_proof(df_ols, "free_ols", spec_ols, ols_raw, _sha(b"ols"))

            # 1) free_ols mutant: perturb 2nd call beta -> ols_scale & row_permutation become "different"
            from killstata_econometrics_engine import verification_oracles as vo
            real_fit_ols = vo._fit_free_ols
            calls = {"n": 0}

            def mutant_ols(*args, **kwargs):
                res = real_fit_ols(*args, **kwargs)
                calls["n"] += 1
                if calls["n"] >= 2 and res and res["stable"]:
                    res = dict(res)
                    res["beta"] = res["beta"] + 0.5
                return res

            with patch.object(vo, "_fit_free_ols", side_effect=mutant_ols):
                rep = verify_oracle(method="free_ols", frame=dec, spec=spec_ols, result_raw=ols_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation", "ols_scale"))
            inv = {i["name"]: i for i in rep["items"] if i["scope"] == "invariant"}
            self.assertEqual(inv["row_permutation"]["status"], "different")
            self.assertIs(inv["row_permutation"]["observed"], False)
            self.assertEqual(inv["ols_scale"]["status"], "different")
            self.assertIs(inv["ols_scale"]["observed"], False)

            # 2) free_ols exception injection: fail-closed without path leak
            calls["n"] = 0

            def raising_ols(*args, **kwargs):
                calls["n"] += 1
                if calls["n"] >= 2:
                    raise ValueError("/private/secret/path/data.csv")
                return real_fit_ols(*args, **kwargs)

            with patch.object(vo, "_fit_free_ols", side_effect=raising_ols):
                rep_err = verify_oracle(method="free_ols", frame=dec, spec=spec_ols, result_raw=ols_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation", "ols_scale"))
            self.assertEqual(rep_err["executionOutcome"], "failed")
            inv_err = {i["name"]: i for i in rep_err["items"] if i["scope"] == "invariant"}
            self.assertEqual(inv_err["row_permutation"]["status"], "unknown")
            self.assertEqual(inv_err["row_permutation"]["reason"], "variant_reference_execution_failed")
            self.assertEqual(inv_err["ols_scale"]["status"], "not_applicable")
            self.assertEqual(inv_err["ols_scale"]["reason"], "previous_variant_failed")
            self.assertNotIn("/private/secret/path", json.dumps(rep_err))

            # 3) did_static mutant
            g = np.repeat([0, 1], 40)
            p = np.tile([0, 1], 40)
            df_did = pd.DataFrame({"y": 1.0 + 0.5 * g + 0.7 * p + 2.0 * g * p + rng.normal(scale=0.2, size=80), "g": g, "p": p})
            csv_did = Path(tmp) / "did.csv"
            df_did.to_csv(csv_did, index=False)
            spec_did = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": [], "covariance": "HC1"}
            obs_did = _execute("did_static", csv_did, spec_did, Path(tmp) / "did_out")
            raw_did = Path(obs_did["resultPath"]).read_bytes()
            v_d, dec_d, sm_d, pr_d, _ = _meta_and_proof(df_did, "did_static", spec_did, raw_did, _sha(csv_did.read_bytes()))
            real_did = vo._fit_did_static
            c_did = {"n": 0}

            def mutant_did(*args, **kwargs):
                res = real_did(*args, **kwargs)
                c_did["n"] += 1
                if c_did["n"] >= 2 and res["stable"]:
                    res = dict(res)
                    res["params"] = res["params"] + 0.5
                return res

            with patch.object(vo, "_fit_did_static", side_effect=mutant_did):
                rep_did = verify_oracle(method="did_static", frame=dec_d, spec=spec_did, result_raw=raw_did, verification_id=v_d, source_meta=sm_d, sample_proof=pr_d, checks=("irrelevant_column",))
            self.assertEqual(next(i for i in rep_did["items"] if i["name"] == "irrelevant_column")["status"], "different")

            # 4) did2s mutant
            csv_mp = FIXTURES / "mpdta_did.csv"
            df_mp = pd.read_csv(csv_mp)
            spec_mp = {"dependentVar": "lemp", "treatmentVar": "did2s_treated", "entityVar": "countyreal", "timeVar": "year", "relativeTimeVar": "event_time", "clusterVar": "countyreal", "covariates": [], "referencePeriod": -1.0}
            obs_mp = _execute("did2s", csv_mp, spec_mp, Path(tmp) / "mp_out")
            raw_mp = Path(obs_mp["resultPath"]).read_bytes()
            v_mp, dec_mp, sm_mp, pr_mp, _ = _meta_and_proof(df_mp, "did2s", spec_mp, raw_mp, _sha(csv_mp.read_bytes()))
            real_did2s = vo._estimate_did2s
            c_mp = {"n": 0}

            def mutant_did2s(*args, **kwargs):
                res = real_did2s(*args, **kwargs)
                c_mp["n"] += 1
                if c_mp["n"] >= 2 and res["status"] == "ok":
                    res = dict(res)
                    res["delta"] = res["delta"] + 0.5
                return res

            with patch.object(vo, "_estimate_did2s", side_effect=mutant_did2s):
                rep_mp = verify_oracle(method="did2s", frame=dec_mp, spec=spec_mp, result_raw=raw_mp, verification_id=v_mp, source_meta=sm_mp, sample_proof=pr_mp, checks=("entity_relabel",))
            self.assertEqual(next(i for i in rep_mp["items"] if i["name"] == "entity_relabel")["status"], "different")

            # 5) iv_2sls mutant
            df_iv = pd.read_csv(FIXTURES / "card1995.csv")[["lwage", "educ", "exper", "nearc4"]].dropna().reset_index(drop=True)
            csv_iv = Path(tmp) / "iv.csv"
            df_iv.to_csv(csv_iv, index=False)
            spec_iv = {"dependentVar": "lwage", "treatmentVar": "educ", "covariates": ["exper"], "instrumentVars": ["nearc4"], "covariance": "robust"}
            obs_iv = _execute("iv_2sls", csv_iv, {**spec_iv, "instrumentJustification": "college proximity instrument"}, Path(tmp) / "iv_out")
            raw_iv = Path(obs_iv["resultPath"]).read_bytes()
            v_iv, dec_iv, sm_iv, pr_iv, _ = _meta_and_proof(df_iv, "iv_2sls", spec_iv, raw_iv, _sha(csv_iv.read_bytes()))
            real_iv = vo._fit_iv_2sls
            c_iv = {"n": 0}

            def mutant_iv(*args, **kwargs):
                res = real_iv(*args, **kwargs)
                c_iv["n"] += 1
                if c_iv["n"] >= 2 and res["stable"]:
                    res = dict(res)
                    res["beta"] = res["beta"] + 0.5
                return res

            with patch.object(vo, "_fit_iv_2sls", side_effect=mutant_iv):
                rep_iv = verify_oracle(method="iv_2sls", frame=dec_iv, spec=spec_iv, result_raw=raw_iv, verification_id=v_iv, source_meta=sm_iv, sample_proof=pr_iv, checks=("ols_scale",))
            self.assertEqual(next(i for i in rep_iv["items"] if i["name"] == "ols_scale")["status"], "different")

            # 6) rdd_sharp mutant
            df_rdd = pd.read_csv(FIXTURES / "rdrobust_senate.csv").dropna(subset=["vote", "margin"]).reset_index(drop=True)
            csv_rdd = Path(tmp) / "rdd.csv"
            df_rdd.to_csv(csv_rdd, index=False)
            spec_rdd = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0, "covariates": []}
            obs_rdd = _execute("rdd_sharp", csv_rdd, spec_rdd, Path(tmp) / "rdd_out")
            raw_rdd = Path(obs_rdd["resultPath"]).read_bytes()
            v_r, dec_r, sm_r, pr_r, _ = _meta_and_proof(df_rdd, "rdd_sharp", spec_rdd, raw_rdd, _sha(csv_rdd.read_bytes()))
            real_rdd = vo._rdd_local_linear
            c_r = {"n": 0}

            def mutant_rdd(*args, **kwargs):
                tau, se, nl, nr, reason = real_rdd(*args, **kwargs)
                c_r["n"] += 1
                if c_r["n"] >= 4 and tau is not None:
                    return tau + 0.5, se, nl, nr, reason
                return tau, se, nl, nr, reason

            with patch.object(vo, "_rdd_local_linear", side_effect=mutant_rdd):
                rep_r = verify_oracle(method="rdd_sharp", frame=dec_r, spec=spec_rdd, result_raw=raw_rdd, verification_id=v_r, source_meta=sm_r, sample_proof=pr_r, checks=("row_permutation",))
            self.assertEqual(next(i for i in rep_r["items"] if i["name"] == "row_permutation")["status"], "different")

            # 7) psm_matching mutant
            csv_psm = FIXTURES / "nsw_dw_analysis.csv"
            df_psm = pd.read_csv(csv_psm)
            spec_psm = {"dependentVar": "re78", "treatmentVar": "treat", "analysisUnitVar": "unit_id", "preTreatmentAggregation": "not_applicable", "covariates": ["age", "age_squared", "education", "black", "hispanic", "nodegree"]}
            obs_psm = _execute("psm_matching", csv_psm, spec_psm, Path(tmp) / "psm_out")
            raw_psm = Path(obs_psm["resultPath"]).read_bytes()
            v_p, dec_p, sm_p, pr_p, _ = _meta_and_proof(df_psm, "psm_matching", spec_psm, raw_psm, _sha(csv_psm.read_bytes()))
            real_psm = vo._fit_psm_matching
            c_p = {"n": 0}

            def mutant_psm(*args, **kwargs):
                res = real_psm(*args, **kwargs)
                c_p["n"] += 1
                if c_p["n"] >= 2 and res["status"] == "ok":
                    res = dict(res)
                    res["att"] = res["att"] + 0.5
                return res

            with patch.object(vo, "_fit_psm_matching", side_effect=mutant_psm):
                rep_p = verify_oracle(method="psm_matching", frame=dec_p, spec=spec_psm, result_raw=raw_psm, verification_id=v_p, source_meta=sm_p, sample_proof=pr_p, checks=("row_permutation",))
            self.assertEqual(next(i for i in rep_p["items"] if i["name"] == "row_permutation")["status"], "different")

    def test_did2s_large_panel_stage1_collinear_and_disconnected_and_ill_scaled(self):
        # Subcase A: time-invariant covariate x_inv detected equally on n_ent=50 and n_ent=520
        for n_ent in (50, 520):
            rows = []
            for e in range(n_ent):
                treated_unit = e < (n_ent // 2)
                x_inv = float(e % 7)
                for t in range(4):
                    tr = 1 if (treated_unit and t >= 2) else 0
                    rel = float(t - 2) if treated_unit else float("-inf")
                    y_val = 1.0 + 0.1 * e + 0.2 * t + 1.5 * tr
                    rows.append({"countyreal": e, "year": t, "did2s_treated": tr, "event_time": rel, "x_inv": x_inv, "lemp": y_val})
            df_a = pd.DataFrame(rows)
            spec_a = {
                "dependentVar": "lemp", "treatmentVar": "did2s_treated",
                "entityVar": "countyreal", "timeVar": "year",
                "relativeTimeVar": "event_time", "clusterVar": "countyreal",
                "covariates": ["x_inv"], "referencePeriod": -1.0,
            }
            dummy_obs = _doc({"rowsUsed": len(df_a), "referencePeriod": -1.0, "clusterCounts": {"countyreal": n_ent}, "coefficients": [], "primary": {}})
            vid, dec, sm_meta, proof, _ = _meta_and_proof(df_a, "did2s", spec_a, dummy_obs, _sha(b"subcase_a"))
            rep = verify_oracle(method="did2s", frame=dec, spec=spec_a, result_raw=dummy_obs, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
            self.assertEqual(rep["executionOutcome"], "completed")
            pre = next(d for d in rep["diagnostics"] if d["name"] == "pretrend_wald")
            self.assertEqual(pre["status"], "unknown")
            self.assertEqual(pre["reason"], "stage1_unidentified_fixed_effects")
            self.assertFalse(any(i["name"].startswith("coefficient:") or i["name"].startswith("std_error:") for i in rep["items"]))

        # Subcase B: n_ent=520 disconnected untreated bipartite FE graph despite marginal entity/time coverage
        rows_b = []
        for e in range(520):
            if e < 260:
                for t in (0, 1, 2, 3):
                    tr = 1 if t >= 2 else 0
                    rows_b.append({"countyreal": e, "year": t, "did2s_treated": tr, "event_time": float(t - 2), "lemp": 1.0 + 0.5 * tr})
            else:
                for t in (2, 3):
                    rows_b.append({"countyreal": e, "year": t, "did2s_treated": 0, "event_time": float("-inf"), "lemp": 1.0})
        df_b = pd.DataFrame(rows_b)
        spec_b = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": [], "referencePeriod": -1.0,
        }
        dummy_obs_b = _doc({"rowsUsed": len(df_b), "referencePeriod": -1.0, "clusterCounts": {"countyreal": 520}, "coefficients": [], "primary": {}})
        vid_b, dec_b, sm_b, pr_b, _ = _meta_and_proof(df_b, "did2s", spec_b, dummy_obs_b, _sha(b"subcase_b"))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            rep_b = verify_oracle(method="did2s", frame=dec_b, spec=spec_b, result_raw=dummy_obs_b, verification_id=vid_b, source_meta=sm_b, sample_proof=pr_b)
        self.assertFalse(any("MatrixRankWarning" in w.category.__name__ for w in caught), [str(w.message) for w in caught])
        self.assertEqual(rep_b["executionOutcome"], "completed")
        pre_b = next(d for d in rep_b["diagnostics"] if d["name"] == "pretrend_wald")
        self.assertEqual(pre_b["status"], "unknown")
        self.assertEqual(pre_b["reason"], "stage1_unidentified_fixed_effects")

        # Subcase C: n_ent=520 valid ill-scaled covariate x = 1e5 + tv_noise parity against _execute("did2s", ...)
        rng = np.random.default_rng(77)
        rows_c = []
        for e in range(520):
            treated_unit = e < 260
            for t in range(4):
                tr = 1 if (treated_unit and t >= 2) else 0
                rel = float(t - 2) if treated_unit else float("-inf")
                x_val = 1e5 + float(rng.normal())
                y_val = 2.0 * x_val + 0.1 * (e % 11) + 0.2 * t + 1.5 * tr + float(rng.normal(scale=0.1))
                rows_c.append({"countyreal": e, "year": t, "did2s_treated": tr, "event_time": rel, "x": x_val, "lemp": y_val})
        df_c = pd.DataFrame(rows_c)
        spec_c = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": ["x"], "referencePeriod": -1.0,
        }
        with tempfile.TemporaryDirectory() as tmp:
            csv_c = Path(tmp) / "did2s_520.csv"
            df_c.to_csv(csv_c, index=False)
            obs_c = _execute("did2s", csv_c, spec_c, Path(tmp) / "out")
            raw_c = Path(obs_c["resultPath"]).read_bytes()
            vid_c, dec_c, sm_c, pr_c, _ = _meta_and_proof(df_c, "did2s", spec_c, raw_c, _sha(csv_c.read_bytes()))
            rep_c = verify_oracle(method="did2s", frame=dec_c, spec=spec_c, result_raw=raw_c, verification_id=vid_c, source_meta=sm_c, sample_proof=pr_c, checks=("row_permutation", "entity_relabel"))
            self.assertEqual(rep_c["executionOutcome"], "completed")
            self.assertTrue(all(i["status"] == "matched" for i in rep_c["items"] if i["scope"] in ("coefficient", "invariant") or i["name"].startswith("std_error:")), rep_c["items"])
            pre_c = next(d for d in rep_c["diagnostics"] if d["name"] == "pretrend_wald")
            self.assertEqual(pre_c["status"], "matched")

        # Also verify extreme 1e8 + noise covariate keeps Stage 2 delta near DGP (1.5) without normal-equation squaring collapse
        from killstata_econometrics_engine.verification_oracles import _ORACLE_POLICIES, _estimate_did2s
        rows_1e8 = []
        for e in range(520):
            treated_unit = e < 260
            for t in range(4):
                tr = 1 if (treated_unit and t >= 2) else 0
                rel = float(t - 2) if treated_unit else float("-inf")
                x_val = 1e8 + float(rng.normal())
                y_val = 2.0 * x_val + 0.1 * (e % 11) + 0.2 * t + 1.5 * tr + float(rng.normal(scale=0.1))
                rows_1e8.append({"countyreal": e, "year": t, "did2s_treated": tr, "event_time": rel, "x": x_val, "lemp": y_val})
        est_1e8 = _estimate_did2s(pd.DataFrame(rows_1e8), "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", ["x"], -1.0, _ORACLE_POLICIES["builtin-did2s-v1"])
        self.assertEqual(est_1e8["status"], "ok")
        idx_0 = est_1e8["included_rel"].index(0.0)
        self.assertAlmostEqual(float(est_1e8["delta"][idx_0]), 1.5, delta=0.05)

    def test_rdd_sharp_discrete_mass_point_rank_deficient_no_warning(self):
        rng = np.random.default_rng(11)
        x_l = np.full(10, -0.5)
        y_l = 1.0 + rng.normal(scale=0.05, size=10)
        x_r = np.linspace(0.0, 0.9, 10)
        y_r = 4.0 + 0.5 * x_r + rng.normal(scale=0.05, size=10)
        df = pd.DataFrame({"vote": np.concatenate([y_l, y_r]), "margin": np.concatenate([x_l, x_r])})
        spec = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0, "covariates": []}
        obs_raw = _doc({"rowsUsed": 20, "bandwidth": {"h": 1.0}, "nEffective": {"left": 10, "right": 10}, "conventional": {"estimate": 3.0}, "robust": {"stdError": 0.5}})
        vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "rdd_sharp", spec, obs_raw, _sha(b"rdd_mass"))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            rep = verify_oracle(method="rdd_sharp", frame=dec, spec=spec, result_raw=obs_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation",))
        self.assertFalse(any("SingularMatrix" in w.category.__name__ or "RankWarning" in w.category.__name__ for w in caught), [str(w.message) for w in caught])
        items = {i["name"]: i for i in rep["items"]}
        diags = {d["name"]: d for d in rep["diagnostics"]}
        self.assertEqual(items["coefficient:conventional"]["status"], "unknown")
        self.assertEqual(items["coefficient:conventional"]["reason"], "rank_deficient")
        self.assertIsNone(items["coefficient:conventional"]["expected"])
        self.assertEqual(diags["rdd_bandwidth_sensitivity"]["status"], "not_applicable")
        self.assertEqual(diags["rdd_bandwidth_sensitivity"]["reason"], "rank_deficient")
        self.assertEqual(items["row_permutation"]["status"], "not_applicable")

    def test_psm_matching_single_treated_or_control_smd_guard_no_warning(self):
        n = 25
        x1 = np.linspace(-1.0, 1.0, n)
        x2 = np.sin(np.arange(n, dtype=float))
        t = np.zeros(n, dtype=int)
        t[12] = 1  # single treated unit right in the center of covariates
        y = 2.5 * t + 1.0
        df = pd.DataFrame({"y": y, "t": t, "x1": x1, "x2": x2})
        spec = {"dependentVar": "y", "treatmentVar": "t", "covariates": ["x1", "x2"]}
        obs_raw = _doc({"rowsUsed": n, "treatedCount": 1, "controlCount": n - 1, "matchedTreatedCount": 1, "unmatchedTreatedCount": 0, "reusedControlCount": 0, "att": 2.5})
        vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "psm_matching", spec, obs_raw, _sha(b"psm_single"))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            rep = verify_oracle(method="psm_matching", frame=dec, spec=spec, result_raw=obs_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation", "irrelevant_column"))
        self.assertFalse(any(issubclass(w.category, RuntimeWarning) for w in caught), [str(w.message) for w in caught])
        items = {i["name"]: i for i in rep["items"]}
        diags = {d["name"]: d for d in rep["diagnostics"]}
        self.assertEqual(items["att"]["status"], "matched")
        self.assertEqual(items["postMatchMaxAbsSmd"]["status"], "unknown")
        self.assertEqual(items["postMatchMaxAbsSmd"]["reason"], "insufficient_group_size_for_smd")
        self.assertEqual(diags["psm_balance_smd"]["status"], "unknown")
        self.assertEqual(diags["psm_balance_smd"]["reason"], "insufficient_group_size_for_smd")
        self.assertEqual(items["row_permutation"]["status"], "matched")
        self.assertEqual(items["irrelevant_column"]["status"], "matched")

    def test_empty_or_missing_observed_coefficients_not_silently_skipped(self):
        rng = np.random.default_rng(5)
        # 1) did_static with coefficients=[]
        g = np.repeat([0, 1], 20)
        p = np.tile([0, 1], 20)
        df_did = pd.DataFrame({"y": 1.0 + g + p + 2.0 * g * p + rng.normal(scale=0.1, size=40), "g": g, "p": p})
        spec_did = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": [], "covariance": "HC1"}
        obs_did = _doc({"rowsUsed": 40, "coefficients": []})
        v1, d1, sm1, pr1, _ = _meta_and_proof(df_did, "did_static", spec_did, obs_did, _sha(b"did_empty"))
        rep_did = verify_oracle(method="did_static", frame=d1, spec=spec_did, result_raw=obs_did, verification_id=v1, source_meta=sm1, sample_proof=pr1)
        coef_did = [i for i in rep_did["items"] if i["scope"] == "coefficient"]
        self.assertEqual(len(coef_did), 4)
        self.assertTrue(all(i["status"] == "unknown" and i["reason"] == "observed_coefficient_missing" for i in coef_did))

        # 2) did2s with coefficients=[] and primary={}
        df_mp = pd.read_csv(FIXTURES / "mpdta_did.csv")
        spec_mp = {"dependentVar": "lemp", "treatmentVar": "did2s_treated", "entityVar": "countyreal", "timeVar": "year", "relativeTimeVar": "event_time", "clusterVar": "countyreal", "covariates": [], "referencePeriod": -1.0}
        obs_mp = _doc({"rowsUsed": len(df_mp), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_mp["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        v2, d2, sm2, pr2, _ = _meta_and_proof(df_mp, "did2s", spec_mp, obs_mp, _sha(b"did2s_empty"))
        rep_mp = verify_oracle(method="did2s", frame=d2, spec=spec_mp, result_raw=obs_mp, verification_id=v2, source_meta=sm2, sample_proof=pr2)
        coef_mp = {i["name"]: i for i in rep_mp["items"] if i["scope"] == "coefficient"}
        self.assertIn("coefficient:att_event_0", coef_mp)
        self.assertTrue(all(i["status"] == "unknown" and i["reason"] == "observed_coefficient_missing" for i in coef_mp.values()))

        # 3) iv_2sls with coefficients=[]
        df_iv = pd.read_csv(FIXTURES / "card1995.csv")[["lwage", "educ", "exper", "nearc4"]].dropna().reset_index(drop=True)
        spec_iv = {"dependentVar": "lwage", "treatmentVar": "educ", "covariates": ["exper"], "instrumentVars": ["nearc4"], "covariance": "robust"}
        obs_iv = _doc({"rowsUsed": len(df_iv), "coefficients": []})
        v3, d3, sm3, pr3, _ = _meta_and_proof(df_iv, "iv_2sls", spec_iv, obs_iv, _sha(b"iv_empty"))
        rep_iv = verify_oracle(method="iv_2sls", frame=d3, spec=spec_iv, result_raw=obs_iv, verification_id=v3, source_meta=sm3, sample_proof=pr3)
        coef_iv = [i for i in rep_iv["items"] if i["scope"] == "coefficient"]
        self.assertEqual(len(coef_iv), 3)
        self.assertTrue(all(i["status"] == "unknown" and i["reason"] == "observed_coefficient_missing" for i in coef_iv))

    def test_free_ols_rejects_missing_cluster_over_two_clusters_and_duplicate_intercept(self):
        from killstata_econometrics_engine.verification_oracles import _ORACLE_POLICIES, _fit_free_ols

        rng = np.random.default_rng(2026)
        n = 40
        c1 = np.repeat(np.arange(4), 10).astype(float)
        c2 = np.tile(np.repeat(np.arange(5), 2), 4)
        c3 = np.tile(np.arange(4), 10)
        x1 = rng.normal(size=n)
        y = 1.0 + 2.0 * x1 + rng.normal(scale=0.1, size=n)
        df = pd.DataFrame({"y": y, "x1": x1, "c1": c1, "c2": c2, "c3": c3})

        def _make_record(names: list[str], cluster_cols: list[str], *, lib: str = "pyfixest") -> dict:
            k = len(names)
            return {
                "schema_version": 2,
                "library": lib,
                "library_version": "0.60.0" if lib == "pyfixest" else "0.15.0",
                "model_class": "Feols" if lib == "pyfixest" else "OLS",
                "spec": "y ~ x1",
                "dependent": "y",
                "label": None,
                "coefficients": {
                    "names": names,
                    "estimate": [1.0] * k,
                    "std_error": [0.1] * k,
                    "t": [10.0] * k,
                    "p": [0.0] * k,
                    "ci_low": [0.8] * k,
                    "ci_high": [1.2] * k,
                },
                "vcov": {
                    "names": names,
                    "matrix": np.eye(k).tolist(),
                    "type": "CRV" if cluster_cols else "nonrobust",
                    "detail": "CRV1" if cluster_cols else None,
                },
                "nobs": n,
                "df": {"resid": n - k, "model": k},
                "fixed_effects": [],
                "clusters": {"variables": cluster_cols, "counts": {}, "note": "test"},
                "sample": {"nobs": n, "used_rows": n, "mask": None, "mask_note": None, "index": None},
                "r2": 0.9,
                "r2_within": None,
                "environment": {"python": "3.12.13"},
                "identity": {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None},
                "analysis_sample": {
                    "count": n, "identity_columns": [], "ordered_hash": None, "set_hash": None,
                    "source_refs": [], "derivation_refs": [], "alignment": "unknown", "reason": "test",
                },
                "inference": {
                    "distribution": "t", "df": 3.0 if cluster_cols else float(n - k), "ci_level": 0.95,
                    "small_sample": {"use_correction": True, "adjust_df": True},
                    "library_config": (
                        {
                            "method": "feols", "is_iv": False, "vcov_detail": "CRV1",
                            "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"},
                        }
                        if lib == "pyfixest"
                        else {"cov_type": "nonrobust", "use_t": True}
                    ),
                },
                "evidence": {"": {"source": "unknown", "reason": "test"}},
            }

        source_meta = {
            "workspaceId": str(uuid4()), "threadId": str(uuid4()), "runId": str(uuid4()),
            "specId": "1" * 16, "inputSHA256": "a" * 64, "resultSHA256": "b" * 64, "specSHA256": "c" * 64,
        }
        proof = {
            "physicalCount": n, "statisticalNobs": n,
            "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64,
        }

        # (a) NaN / None in clusterBy must raise INVALID_ARGUMENT (sample.cluster)
        raw_1cl = _doc(_make_record(["Intercept", "x1"], ["c1"]))
        for bad_val in (np.nan, None):
            df_bad_cl = df.copy()
            if bad_val is None:
                df_bad_cl["c1"] = [None if i == 0 else f"g{int(v)}" for i, v in enumerate(df_bad_cl["c1"])]
            else:
                df_bad_cl.loc[0, "c1"] = np.nan
            with self.assertRaises(EngineError) as ctx:
                verify_oracle(
                    method="free_ols", frame=df_bad_cl,
                    spec={"dependent": "y", "explanatory": ["x1"], "fixedEffects": [], "clusterBy": ["c1"]},
                    result_raw=raw_1cl, verification_id=str(uuid4()), source_meta=source_meta, sample_proof=proof,
                )
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx.exception.field, "sample.cluster")

        # (b) >2 clusterBy columns must fail explicitly via verify_oracle and direct _fit_free_ols
        rec_3cl = _make_record(["Intercept", "x1"], ["c1", "c2", "c3"])
        raw_3cl = _doc(rec_3cl)
        with self.assertRaises(EngineError) as ctx_3cl:
            verify_oracle(
                method="free_ols", frame=df,
                spec={"dependent": "y", "explanatory": ["x1"], "fixedEffects": [], "clusterBy": ["c1", "c2", "c3"]},
                result_raw=raw_3cl, verification_id=str(uuid4()), source_meta=source_meta, sample_proof=proof,
            )
        self.assertEqual(ctx_3cl.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(ctx_3cl.exception.field, "sample.count_or_roles")

        with self.assertRaises(EngineError) as ctx_fit_3cl:
            _fit_free_ols(
                df, "y", ["x1"], ["Intercept", "x1"], True, [], ["c1", "c2", "c3"],
                rec_3cl, _ORACLE_POLICIES["builtin-free-ols-v1"],
            )
        self.assertEqual(ctx_fit_3cl.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(ctx_fit_3cl.exception.field, "sample.count_or_roles")

        # (c) Duplicate intercept aliases ["Intercept", "const", "x1"] must raise INVALID_ARGUMENT (result.duplicate_coef_names)
        raw_dup_icpt = _doc(_make_record(["Intercept", "const", "x1"], [], lib="statsmodels"))
        with self.assertRaises(EngineError) as ctx_icpt:
            verify_oracle(
                method="free_ols", frame=df,
                spec={"dependent": "y", "explanatory": ["x1"], "fixedEffects": [], "clusterBy": []},
                result_raw=raw_dup_icpt, verification_id=str(uuid4()), source_meta=source_meta, sample_proof=proof,
            )
        self.assertEqual(ctx_icpt.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(ctx_icpt.exception.field, "result.duplicate_coef_names")

    def test_entity_relabel_non_range_index_did2s_and_free_ols(self):
        # 1) did2s with non-RangeIndex DataFrame
        csv_path = FIXTURES / "mpdta_did.csv"
        df_did = pd.read_csv(csv_path)
        spec_did = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": [], "referencePeriod": -1.0,
        }
        with tempfile.TemporaryDirectory() as tmp:
            obs_did = _execute("did2s", csv_path, spec_did, Path(tmp) / "did2s")
            raw_did = Path(obs_did["resultPath"]).read_bytes()
            vid_d, _, sm_d, pr_d, _ = _meta_and_proof(df_did, "did2s", spec_did, raw_did, _sha(csv_path.read_bytes()))
            df_did_nr = df_did.copy(deep=True)
            nr_idx_did = pd.Index(np.arange(100, 100 + 2 * len(df_did_nr), 2))
            df_did_nr.index = nr_idx_did
            rep_did = verify_oracle(
                method="did2s", frame=df_did_nr, spec=spec_did, result_raw=raw_did,
                verification_id=vid_d, source_meta=sm_d, sample_proof=pr_d, checks=("entity_relabel",),
            )
            self.assertEqual(rep_did["executionOutcome"], "completed")
            inv_did = next(i for i in rep_did["items"] if i["name"] == "entity_relabel")
            self.assertEqual(inv_did["status"], "matched", inv_did)
            self.assertIs(inv_did["observed"], True)
            self.assertTrue(df_did_nr.index.equals(nr_idx_did))

            # 2) free_ols with FE + cluster on non-RangeIndex DataFrame
            import pyfixest as pf

            rng = np.random.default_rng(314)
            n = 120
            unit = np.repeat(np.arange(20), 6)
            year = np.tile(np.arange(6), 20)
            x1 = rng.normal(size=n) + 0.3 * unit
            y = 1.0 + 2.2 * x1 + 0.4 * unit + 0.2 * year + rng.normal(scale=0.3, size=n)
            ident = make_read_identity("d" * 64, {"format": "csv"}, range(1, n + 1))
            df_fe = pd.DataFrame({
                "y": y, "x1": x1, "unit": unit, "year": year,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            fe_fit = pf.feols("y ~ x1 | unit + year", data=df_fe, vcov={"CRV1": "unit"})
            fe_p = Path(tmp) / "pf_fe.json"
            save_result(fe_fit, fe_p, data=df_fe, csv_table=False)
            fe_raw = fe_p.read_bytes()
            fe_spec = {"dependent": "y", "explanatory": ["x1"], "fixedEffects": ["unit", "year"], "clusterBy": ["unit"]}
            vid_f, _, sm_f, pr_f, _ = _meta_and_proof(df_fe, "free_ols", fe_spec, fe_raw, _sha(b"input"))
            df_fe_nr = df_fe.copy(deep=True)
            nr_idx_fe = pd.Index(np.arange(500, 500 + 2 * len(df_fe_nr), 2))
            df_fe_nr.index = nr_idx_fe
            rep_fe = verify_oracle(
                method="free_ols", frame=df_fe_nr, spec=fe_spec, result_raw=fe_raw,
                verification_id=vid_f, source_meta=sm_f, sample_proof=pr_f, checks=("entity_relabel",),
            )
            self.assertEqual(rep_fe["executionOutcome"], "completed")
            inv_fe = next(i for i in rep_fe["items"] if i["name"] == "entity_relabel")
            self.assertEqual(inv_fe["status"], "matched", inv_fe)
            self.assertIs(inv_fe["observed"], True)
            self.assertTrue(df_fe_nr.index.equals(nr_idx_fe))

    def test_tier5_did2s_singular_pretrend_vcov_returns_unknown_not_3e18(self):
        rng = np.random.default_rng(17)
        rows = []
        # 6 entities across 3 clusters, 6 periods -> 4 finite negative pre-periods (-5, -4, -3, -2) > 3 clusters
        for e in range(6):
            cl = e % 3
            treat_yr = 5 if e < 4 else 99
            for t in range(6):
                treated = int(t >= treat_yr)
                rel = float(t - treat_yr) if treat_yr < 99 else float("-inf")
                y = 1.0 + 0.2 * e + 0.1 * t + 0.5 * treated + float(rng.normal(scale=0.1))
                rows.append({"y": y, "d": treated, "entity": e, "year": t, "rel": rel, "cl": cl})
        df = pd.DataFrame(rows)
        spec = {
            "dependentVar": "y", "treatmentVar": "d",
            "entityVar": "entity", "timeVar": "year",
            "relativeTimeVar": "rel", "clusterVar": "cl",
            "covariates": [], "referencePeriod": -1.0,
        }
        obs_raw = _doc({"rowsUsed": len(df), "referencePeriod": -1.0, "clusterCounts": {"cl": 3}, "coefficients": [], "primary": {}})
        vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "did2s", spec, obs_raw, _sha(b"did2s_singular"))
        rep = verify_oracle(method="did2s", frame=dec, spec=spec, result_raw=obs_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
        pre = next(d for d in rep["diagnostics"] if d["name"] == "pretrend_wald")
        self.assertEqual(pre["status"], "unknown")
        self.assertEqual(pre["reason"], "pretrend_vcov_singular")
        self.assertIsNone(pre["statistic"])
        self.assertIsNone(pre["p"])

    def test_tier5_free_ols_saturated_statsmodels_avoids_zero_division(self):
        import statsmodels.formula.api as smf

        df = pd.DataFrame({"y": [1.0, 2.0], "x": [0.0, 1.0]})
        spec = {"dependent": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}
        with tempfile.TemporaryDirectory() as tmp:
            for cov_type in ("nonrobust", "HC1"):
                with self.subTest(cov_type=cov_type):
                    fit = smf.ols("y ~ x", data=df).fit(cov_type=cov_type, use_t=False)
                    out_p = Path(tmp) / f"sat_{cov_type}.json"
                    save_result(fit, out_p, data=df, csv_table=False)
                    raw = out_p.read_bytes()
                    vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "free_ols", spec, raw, _sha(b"sat"))
                    rep = verify_oracle(method="free_ols", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                    self.assertEqual(rep["executionOutcome"], "completed")
                    coefs = [i for i in rep["items"] if i["scope"] == "coefficient"]
                    self.assertTrue(coefs and all(i["status"] == "matched" for i in coefs))
                    inf_items = [i for i in rep["items"] if i["scope"] == "inference"]
                    self.assertTrue(inf_items and all(i["status"] == "not_comparable" and i["reason"] == "insufficient_residual_df" for i in inf_items))

    def test_tier5_oracle_sample_rejects_uint64_overflow_and_keeps_safe_uint64(self):
        meta = {
            "workspaceId": str(uuid4()), "threadId": str(uuid4()), "runId": str(uuid4()),
            "specId": "1" * 16, "inputSHA256": "a" * 64,
        }
        spec = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": []}
        res_raw = _doc({"rowsUsed": 2, "coefficients": []})

        for bad_df in (
            pd.DataFrame({"a": pd.Series([2**63 + 5, 1], dtype="uint64"), "y": [1.0, 2.0]}),
            pd.DataFrame({"a": pd.Series([2**63 + 1, pd.NA], dtype="UInt64"), "y": [1.0, 2.0]}),
        ):
            with self.assertRaises(EngineError) as ctx:
                freeze_oracle_sample(bad_df, method="did_static", spec=spec, result_raw=res_raw, source_meta=meta)
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx.exception.field, "sample.int64")

        safe_df = pd.DataFrame({"a": pd.Series([100, 1], dtype="uint64"), "y": [1.0, 2.0]})
        blob = freeze_oracle_sample(safe_df, method="did_static", spec=spec, result_raw=res_raw, source_meta=meta)
        decoded, _ = read_oracle_sample(blob, res_raw, expected_sha256=_sha(blob))
        self.assertEqual(decoded["a"].tolist(), [100, 1])

    def test_tier5_malformed_nested_dicts_and_invalid_observed_scalars(self):
        # 1) Non-dict nested observed objects fail with explicit EngineError (not AttributeError)
        df_rdd = pd.read_csv(FIXTURES / "rdrobust_senate.csv")[["vote", "margin"]].dropna().reset_index(drop=True)
        spec_rdd = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0, "covariates": []}
        for field in ("bandwidth", "nEffective", "conventional", "robust"):
            bad_rdd = {
                "rowsUsed": len(df_rdd),
                "bandwidth": {"h": 15.0},
                "nEffective": {"left": 100, "right": 100},
                "conventional": {"estimate": 5.0},
                "robust": {"stdError": 1.0},
            }
            bad_rdd[field] = ["bad"]
            raw = _doc(bad_rdd)
            vid, dec, sm_meta, proof, _ = _meta_and_proof(df_rdd, "rdd_sharp", spec_rdd, raw, _sha(b"rdd_bad"))
            with self.assertRaises(EngineError) as ctx:
                verify_oracle(method="rdd_sharp", frame=dec, spec=spec_rdd, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

        df_mp = pd.read_csv(FIXTURES / "mpdta_did.csv")
        spec_mp = {"dependentVar": "lemp", "treatmentVar": "did2s_treated", "entityVar": "countyreal", "timeVar": "year", "relativeTimeVar": "event_time", "clusterVar": "countyreal", "covariates": [], "referencePeriod": -1.0}
        raw_mp = _doc({"rowsUsed": len(df_mp), "referencePeriod": -1.0, "clusterCounts": ["bad"], "coefficients": []})
        vid_m, dec_m, sm_m, pr_m, _ = _meta_and_proof(df_mp, "did2s", spec_mp, raw_mp, _sha(b"did2s_bad"))
        with self.assertRaises(EngineError) as ctx_m:
            verify_oracle(method="did2s", frame=dec_m, spec=spec_mp, result_raw=raw_mp, verification_id=vid_m, source_meta=sm_m, sample_proof=pr_m)
        self.assertEqual(ctx_m.exception.code, "INVALID_ARGUMENT")

        df_iv = pd.read_csv(FIXTURES / "card1995.csv")[["lwage", "educ", "exper", "nearc4", "nearc2"]].dropna().reset_index(drop=True)
        spec_iv = {"dependentVar": "lwage", "treatmentVar": "educ", "covariates": ["exper"], "instrumentVars": ["nearc4", "nearc2"], "covariance": "robust"}
        for bad_iv in (
            {"rowsUsed": len(df_iv), "weakInstrument": ["bad"]},
            {"rowsUsed": len(df_iv), "endogeneity": ["bad"]},
            {"rowsUsed": len(df_iv), "overIdentification": ["bad"]},
            {"rowsUsed": len(df_iv), "endogeneity": {"wooldridgeRegression": ["bad"]}},
            {"rowsUsed": len(df_iv), "overIdentification": {"sargan": ["bad"]}},
        ):
            raw_iv = _doc(bad_iv)
            vid_i, dec_i, sm_i, pr_i, _ = _meta_and_proof(df_iv, "iv_test", spec_iv, raw_iv, _sha(b"iv_bad"))
            with self.assertRaises(EngineError) as ctx_i:
                verify_oracle(method="iv_test", frame=dec_i, spec=spec_iv, result_raw=raw_iv, verification_id=vid_i, source_meta=sm_i, sample_proof=pr_i)
            self.assertEqual(ctx_i.exception.code, "INVALID_ARGUMENT")

        # 2) Invalid observed scalars (empty/whitespace/oversize strings, non-scalars) normalize to observed=None, status="unknown", reason="observed_value_invalid"
        for bad_obs, bad_dist in (([123], ""), ({"n": 1}, "   "), (len(df_iv), "x" * 2049)):
            raw_obs = _doc({"rowsUsed": bad_obs, "weakInstrument": {"firstStageStatistic": 10.0, "firstStagePValue": 0.01, "partialRSquared": 0.1, "firstStageStatisticDistribution": bad_dist}})
            vid_o, dec_o, sm_o, pr_o, _ = _meta_and_proof(df_iv, "iv_test", spec_iv, raw_obs, _sha(b"iv_scalar"))
            rep = verify_oracle(method="iv_test", frame=dec_o, spec=spec_iv, result_raw=raw_obs, verification_id=vid_o, source_meta=sm_o, sample_proof=pr_o)
            items = {i["name"]: i for i in rep["items"]}
            self.assertEqual(items["first_stage_dist"]["status"], "unknown")
            self.assertEqual(items["first_stage_dist"]["reason"], "observed_value_invalid")
            self.assertIsNone(items["first_stage_dist"]["observed"])
            if not isinstance(bad_obs, int):
                self.assertEqual(items["physical_count"]["status"], "unknown")
                self.assertEqual(items["physical_count"]["reason"], "observed_value_invalid")
                self.assertIsNone(items["physical_count"]["observed"])

    def test_tier5_weighted_free_ols_returns_not_applicable(self):
        import pyfixest as pf
        import statsmodels.api as sm

        rng = np.random.default_rng(99)
        n = 40
        x = rng.normal(size=n)
        w = rng.uniform(0.5, 2.5, size=n)
        fw = np.where(np.arange(n) % 2 == 0, 1, 2)
        y = 1.0 + 2.0 * x + rng.normal(scale=0.2, size=n)
        df = pd.DataFrame({"y": y, "x": x, "w": w, "fw": fw})
        spec = {"dependent": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}

        with tempfile.TemporaryDirectory() as tmp:
            # 1) Unweighted pyfixest records has_weights=False and still completes
            pf_unw = pf.feols("y ~ x", data=df, vcov="HC1")
            p_unw = Path(tmp) / "pf_unw.json"
            rec_unw = save_result(pf_unw, p_unw, data=df, csv_table=False)
            self.assertFalse(rec_unw["inference"]["library_config"]["has_weights"])

            # 2) Weighted pyfixest (aweights & fweights) records has_weights=True and verify_free_ols returns not_applicable
            for label, mod in (
                ("pf_aw", pf.feols("y ~ x", data=df, weights="w", vcov="HC1")),
                ("pf_fw", pf.feols("y ~ x", data=df, weights="fw", weights_type="fweights", vcov="HC1")),
                ("sm_wls", sm.WLS(df["y"], sm.add_constant(df[["x"]]), weights=df["w"]).fit()),
            ):
                with self.subTest(label=label):
                    out_p = Path(tmp) / f"{label}.json"
                    rec = save_result(mod, out_p, data=df, csv_table=False)
                    if label.startswith("pf_"):
                        self.assertTrue(rec["inference"]["library_config"]["has_weights"])
                    raw = out_p.read_bytes()
                    vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "free_ols", spec, raw, _sha(label.encode()))
                    rep = verify_oracle(method="free_ols", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                    self.assertEqual(rep["executionOutcome"], "not_applicable")
                    self.assertEqual(rep["items"][0]["status"], "not_applicable")
                    self.assertEqual(rep["items"][0]["reason"], "unsupported_weighted_free_ols")

    def test_tier5_did2s_untrusted_term_and_item_name_conform_to_report_contract(self):
        df_mp = pd.read_csv(FIXTURES / "mpdta_did.csv")
        spec_mp = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": [], "referencePeriod": -1.0,
        }
        n_cl = int(df_mp["countyreal"].nunique())
        for tag, bad_term, expect_missing in (
            ("oversize", "x" * 2045 + "::0", False),
            ("nul", "rel\x00::0", True),
            ("surrogate", "rel\ud800::0", True),
        ):
            with self.subTest(tag=tag):
                obs_raw = (json.dumps({
                    "rowsUsed": len(df_mp),
                    "referencePeriod": -1.0,
                    "clusterCounts": {"countyreal": n_cl},
                    "coefficients": [{"term": bad_term, "estimate": 0.0}],
                    "primary": {},
                }, ensure_ascii=tag == "surrogate", allow_nan=False) + "\n").encode("utf-8")
                if tag == "surrogate":
                    vid, dec, sm_meta, proof = (
                        str(uuid4()), df_mp.copy(),
                        {"workspaceId": str(uuid4()), "threadId": str(uuid4()), "runId": str(uuid4()), "specId": "1" * 16, "inputSHA256": _sha(b"surr"), "resultSHA256": _sha(obs_raw), "specSHA256": _sha(b"spec")},
                        {"physicalCount": len(df_mp), "statisticalNobs": len(df_mp), "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64},
                    )
                else:
                    vid, dec, sm_meta, proof, _ = _meta_and_proof(df_mp, "did2s", spec_mp, obs_raw, _sha(tag.encode()))
                rep = verify_oracle(method="did2s", frame=dec, spec=spec_mp, result_raw=obs_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                raw_report = json.dumps(rep, ensure_ascii=False, allow_nan=False).encode("utf-8")
                self.assertGreater(len(raw_report), 0)
                for entry in (*rep["items"], *rep["diagnostics"]):
                    name = entry["name"]
                    self.assertIsInstance(name, str)
                    self.assertTrue(name.strip(), entry)
                    self.assertNotIn("\x00", name, entry)
                    self.assertLessEqual(len(name.encode("utf-8", errors="strict")), 2048, entry)
                coef_0 = next(i for i in rep["items"] if i["name"] == "coefficient:event_time::0")
                if expect_missing:
                    self.assertEqual(coef_0["status"], "unknown")
                    self.assertEqual(coef_0["reason"], "observed_coefficient_missing")

        # Long DataFrame column name (> 2036 bytes) in did_static also produces bounded <= 2048B valid UTF-8 item names
        long_col = "x" * 2045
        rng = np.random.default_rng(7)
        n = 40
        g = np.repeat([0, 1], n // 2)
        p = np.tile([0, 1], n // 2)
        x_vals = rng.normal(size=n)
        y_vals = 1.0 + 0.5 * g + 0.8 * p + 2.0 * (g * p) + 0.4 * x_vals + rng.normal(scale=0.1, size=n)
        df_long = pd.DataFrame({"y": y_vals, "g": g, "p": p, long_col: x_vals})
        spec_long = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": [long_col], "covariance": "HC1"}
        raw_long = _doc({"rowsUsed": n, "coefficients": []})
        vid_l = str(uuid4())
        sm_l = {"workspaceId": str(uuid4()), "threadId": str(uuid4()), "runId": str(uuid4()), "specId": "1" * 16, "inputSHA256": _sha(b"long_col"), "resultSHA256": _sha(raw_long), "specSHA256": _sha(b"spec")}
        pr_l = {"physicalCount": n, "statisticalNobs": n, "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64}
        rep_long = verify_oracle(method="did_static", frame=df_long, spec=spec_long, result_raw=raw_long, verification_id=vid_l, source_meta=sm_l, sample_proof=pr_l)
        self.assertEqual(rep_long["executionOutcome"], "completed")
        for entry in (*rep_long["items"], *rep_long["diagnostics"]):
            name = entry["name"]
            self.assertTrue(name.strip())
            self.assertNotIn("\x00", name)
            self.assertLessEqual(len(name.encode("utf-8", errors="strict")), 2048)

    def test_tier5_free_ols_accepts_spec_dependent_var_parity(self):
        rng = np.random.default_rng(42)
        n = 40
        x = rng.normal(size=n)
        y = 1.0 + 2.5 * x + rng.normal(scale=0.1, size=n)
        ident = make_read_identity("f" * 64, {"format": "csv"}, range(1, n + 1))
        df = pd.DataFrame({"y": y, "x": x, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        fit = fit_statsmodels_ols("y ~ x", df, components=[("row_id", "tbl", ident["namespace"])])
        with tempfile.TemporaryDirectory() as tmp:
            out_p = Path(tmp) / "depvar.json"
            rec = save_result(fit, out_p, data=df, csv_table=False)
            rec["dependent"] = None
            raw = _doc(rec)
            spec_ok = {"dependentVar": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}
            vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "free_ols", spec_ok, raw, _sha(b"depvar_ok"))
            rep = verify_oracle(method="free_ols", frame=dec, spec=spec_ok, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
            self.assertEqual(rep["executionOutcome"], "completed")
            self.assertEqual(next(i for i in rep["items"] if i["name"] == "coefficient:x")["status"], "matched")

            # Spec dependentVar takes precedence over record["dependent"] and rejects missing role column
            rec_with_dep = dict(rec)
            rec_with_dep["dependent"] = "y"
            raw_with_dep = _doc(rec_with_dep)
            spec_bad = {"dependentVar": "missing_y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}
            vid_b, dec_b, sm_b, pr_b, _ = _meta_and_proof(df, "free_ols", spec_bad, raw_with_dep, _sha(b"depvar_bad"))
            rep_bad = verify_oracle(method="free_ols", frame=dec_b, spec=spec_bad, result_raw=raw_with_dep, verification_id=vid_b, source_meta=sm_b, sample_proof=pr_b)
            self.assertEqual(rep_bad["executionOutcome"], "not_applicable")
            self.assertEqual(rep_bad["items"][0]["reason"], "free_ols_missing_role_columns")

    def test_tier5_psm_matching_analysis_unit_var_contract_and_duplicates(self):
        rng = np.random.default_rng(77)
        n = 40
        x = rng.normal(size=n)
        t = np.array([0] * 20 + [1] * 20)
        y = 1.5 * t + x + rng.normal(scale=0.1, size=n)
        unique_units = [f"u{i}" for i in range(n)]
        dup_units = [f"u{i % 20}" for i in range(n)]
        df_unique = pd.DataFrame({"unit_id": unique_units, "y": y, "t": t, "x": x})
        df_dup = pd.DataFrame({"unit_id": dup_units, "y": y, "t": t, "x": x})
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "psm_unique.csv"
            df_unique.to_csv(csv_path, index=False)
            obs = _execute(
                "psm_matching",
                csv_path,
                {"dependentVar": "y", "treatmentVar": "t", "analysisUnitVar": "unit_id", "preTreatmentAggregation": "not_applicable", "covariates": ["x"]},
                Path(tmp) / "out",
            )
            res_raw = Path(obs["resultPath"]).read_bytes()
            base_spec = {"dependentVar": "y", "treatmentVar": "t", "covariates": ["x"], "analysisUnitVar": "unit_id"}
            vid, dec_u, sm_u, pr_u, _ = _meta_and_proof(df_unique, "psm_matching", base_spec, res_raw, _sha(b"psm_u"))

            # Duplicate analysisUnitVar must fail with EngineError("INVALID_ARGUMENT", field="sample.analysisUnitVar")
            with self.assertRaises(EngineError) as ctx_dup:
                verify_oracle(method="psm_matching", frame=df_dup, spec=base_spec, result_raw=res_raw, verification_id=vid, source_meta=sm_u, sample_proof=pr_u)
            self.assertEqual(ctx_dup.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx_dup.exception.field, "sample.analysisUnitVar")

            # Missing analysisUnitVar column must fail with sample.analysisUnitVar
            with self.assertRaises(EngineError) as ctx_missing:
                verify_oracle(method="psm_matching", frame=dec_u, spec={**base_spec, "analysisUnitVar": "no_such_col"}, result_raw=res_raw, verification_id=vid, source_meta=sm_u, sample_proof=pr_u)
            self.assertEqual(ctx_missing.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx_missing.exception.field, "sample.analysisUnitVar")

            # Malformed analysisUnitVar types/blank strings must raise EngineError (never TypeError)
            for bad_val in (123, "", "   ", ["unit_id"]):
                with self.subTest(bad_val=bad_val):
                    with self.assertRaises(EngineError) as ctx_bad:
                        verify_oracle(method="psm_matching", frame=dec_u, spec={**base_spec, "analysisUnitVar": bad_val}, result_raw=res_raw, verification_id=vid, source_meta=sm_u, sample_proof=pr_u)
                    self.assertEqual(ctx_bad.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(ctx_bad.exception.field, "spec.psm_matching.analysisUnitVar")

            # Legacy misused unitVar must be explicitly rejected
            with self.assertRaises(EngineError) as ctx_legacy:
                verify_oracle(method="psm_matching", frame=dec_u, spec={"dependentVar": "y", "treatmentVar": "t", "covariates": ["x"], "unitVar": "unit_id"}, result_raw=res_raw, verification_id=vid, source_meta=sm_u, sample_proof=pr_u)
            self.assertEqual(ctx_legacy.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx_legacy.exception.field, "spec.psm_matching.unitVar")

            # Omitted or None analysisUnitVar remains compatible for cross-sectional calls
            for opt_spec in (
                {"dependentVar": "y", "treatmentVar": "t", "covariates": ["x"]},
                {"dependentVar": "y", "treatmentVar": "t", "covariates": ["x"], "analysisUnitVar": None},
            ):
                rep_ok = verify_oracle(method="psm_matching", frame=dec_u, spec=opt_spec, result_raw=res_raw, verification_id=vid, source_meta=sm_u, sample_proof=pr_u)
                self.assertEqual(rep_ok["executionOutcome"], "completed")

    def test_tier5_free_ols_spec_conflict_and_malformed_list_guards(self):
        rng = np.random.default_rng(88)
        n = 40
        x = rng.normal(size=n)
        y = 1.0 + 2.0 * x + rng.normal(scale=0.1, size=n)
        ident = make_read_identity("c" * 64, {"format": "csv"}, range(1, n + 1))
        df = pd.DataFrame({"y": y, "x": x, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        fit = fit_statsmodels_ols("y ~ x", df, components=[("row_id", "tbl", ident["namespace"])])
        with tempfile.TemporaryDirectory() as tmp:
            rec = save_result(fit, Path(tmp) / "free.json", data=df, csv_table=False)
            raw = _doc(rec)
            vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "free_ols", {"dependent": "y"}, raw, _sha(b"free_guards"))

            with self.assertRaises(EngineError) as ctx_dep:
                verify_oracle(method="free_ols", frame=dec, spec={"dependent": "y", "dependentVar": "other"}, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
            self.assertEqual(ctx_dep.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx_dep.exception.field, "spec.free_ols.dependent")

            for bad_spec, expected_field in (
                ({"dependent": "y", "fixedEffects": None}, "spec.free_ols.fixedEffects"),
                ({"dependent": "y", "clusterBy": "unit"}, "spec.free_ols.clusterBy"),
                ({"dependent": "y", "fixedEffects": [""]}, "spec.free_ols.fixedEffects"),
            ):
                with self.subTest(bad_spec=bad_spec):
                    with self.assertRaises(EngineError) as ctx_list:
                        verify_oracle(method="free_ols", frame=dec, spec=bad_spec, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                    self.assertEqual(ctx_list.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(ctx_list.exception.field, expected_field)

    def test_tier5_spec_type_guards_and_free_ols_parity_and_did2s_empty_df(self):
        rng = np.random.default_rng(101)
        n = 40
        x = rng.normal(size=n)
        g = np.array([0] * 20 + [1] * 20)
        p = np.array([0, 1] * 20)
        t = np.array([0] * 20 + [1] * 20)
        z = rng.normal(size=n)
        y = 1.0 + 1.5 * x + 0.5 * t + rng.normal(scale=0.1, size=n)
        ident = make_read_identity("e" * 64, {"format": "csv"}, range(1, n + 1))
        df = pd.DataFrame({
            "y": y, "x": x, "g": g, "p": p, "t": t, "z": z,
            "ent": np.repeat(np.arange(10), 4),
            "yr": np.tile(np.arange(4), 10),
            "rel": np.tile(np.array([-2.0, -1.0, 0.0, 1.0]), 10),
            "cl": np.repeat(np.arange(5), 8),
            "row_id": pd.Series(ident["row_ids"], dtype="string"),
        })
        fit = fit_statsmodels_ols("y ~ x", df, components=[("row_id", "tbl", ident["namespace"])])
        with tempfile.TemporaryDirectory() as tmp:
            rec = save_result(fit, Path(tmp) / "free.json", data=df, csv_table=False)
            free_raw = _doc(rec)
            did_raw = _doc({"rowsUsed": n, "coefficients": []})
            did2s_raw = _doc({"rowsUsed": n, "referencePeriod": -1.0, "clusterCounts": {"cl": 5}, "coefficients": []})
            iv_raw = _doc({"rowsUsed": n, "coefficients": [], "firstStageStatistic": 10.0})
            rdd_raw = _doc({"rowsUsed": n, "bandwidth": {"h": 1.0}, "nEffective": {"left": 10, "right": 10}, "conventional": {"estimate": 0.5}, "robust": {"stdError": 0.2}})
            psm_raw = _doc({"rowsUsed": n, "treatedCount": 20, "controlCount": 20, "matchedTreatedCount": 18, "unmatchedTreatedCount": 2, "reusedControlCount": 1, "att": 0.5, "caliper": 0.5, "maxMatchDistance": 0.1, "preMatchMaxAbsSmd": 0.1, "postMatchMaxAbsSmd": 0.05, "postMatchSmd": {"x": 0.05}})
            vid = str(uuid4())
            sm_meta = {"workspaceId": str(uuid4()), "threadId": str(uuid4()), "runId": str(uuid4()), "specId": "1" * 16, "inputSHA256": "a" * 64, "resultSHA256": "b" * 64, "specSHA256": "c" * 64}
            proof = {"physicalCount": n, "statisticalNobs": n, "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64}

            # 1) Non-dict spec rejected across all methods (Gap 3)
            for method_name, raw_bytes in (
                ("did_static", did_raw), ("did2s", did2s_raw), ("iv_2sls", iv_raw), ("iv_test", iv_raw),
                ("rdd_sharp", rdd_raw), ("psm_matching", psm_raw), ("free_ols", free_raw),
            ):
                for bad_spec_obj in (None, ["x"], "bad"):
                    with self.subTest(method=method_name, bad_spec=bad_spec_obj):
                        with self.assertRaises(EngineError) as ctx:
                            verify_oracle(method=method_name, frame=df, spec=bad_spec_obj, result_raw=raw_bytes, verification_id=vid, source_meta=sm_meta, sample_proof=proof)  # type: ignore[arg-type]
                        self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")
                        self.assertEqual(ctx.exception.field, "spec")

            # 2) Malformed string-list fields rejected (never TypeError or list("x") split) across all methods (Gap 3)
            bad_lists = (123, "x", [["x"]], [123], [""], ["   "], None)
            method_specs = (
                ("did_static", did_raw, {"dependentVar": "y", "groupVar": "g", "postVar": "p"}, "covariates"),
                ("did2s", did2s_raw, {"dependentVar": "y", "treatmentVar": "t", "entityVar": "ent", "timeVar": "yr", "relativeTimeVar": "rel", "clusterVar": "cl", "referencePeriod": -1.0}, "covariates"),
                ("iv_2sls", iv_raw, {"dependentVar": "y", "treatmentVar": "t", "instrumentVars": ["z"]}, "covariates"),
                ("iv_test", iv_raw, {"dependentVar": "y", "treatmentVar": "t", "instrumentVars": ["z"]}, "covariates"),
                ("rdd_sharp", rdd_raw, {"dependentVar": "y", "runningVar": "x", "cutoff": 0.0}, "covariates"),
                ("psm_matching", psm_raw, {"dependentVar": "y", "treatmentVar": "t"}, "covariates"),
                ("free_ols", free_raw, {"dependent": "y"}, "explanatory"),
                ("free_ols", free_raw, {"dependent": "y"}, "covariates"),
            )
            for method_name, raw_bytes, base_spec, list_key in method_specs:
                for bad_list in bad_lists:
                    with self.subTest(method=method_name, key=list_key, bad_list=bad_list):
                        with self.assertRaises(EngineError) as ctx:
                            verify_oracle(method=method_name, frame=df, spec={**base_spec, list_key: bad_list}, result_raw=raw_bytes, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                        self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

            for bad_instr in (*bad_lists, []):
                for iv_m in ("iv_2sls", "iv_test"):
                    with self.subTest(method=iv_m, bad_instr=bad_instr):
                        with self.assertRaises(EngineError) as ctx:
                            verify_oracle(method=iv_m, frame=df, spec={"dependentVar": "y", "treatmentVar": "t", "instrumentVars": bad_instr}, result_raw=iv_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                        self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

            # 3) Finite non-bool numeric validation on did2s.referencePeriod & rdd_sharp.cutoff (Gap 4)
            for bad_num in (None, True, False, "abc", "-1", [1], float("nan"), float("inf"), float("-inf")):
                with self.subTest(method="did2s", bad_ref=bad_num):
                    with self.assertRaises(EngineError) as ctx_d2s:
                        verify_oracle(
                            method="did2s", frame=df,
                            spec={"dependentVar": "y", "treatmentVar": "t", "entityVar": "ent", "timeVar": "yr", "relativeTimeVar": "rel", "clusterVar": "cl", "referencePeriod": bad_num},
                            result_raw=did2s_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof,
                        )
                    self.assertEqual(ctx_d2s.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(ctx_d2s.exception.field, "spec.did2s.referencePeriod")

                with self.subTest(method="rdd_sharp", bad_cutoff=bad_num):
                    with self.assertRaises(EngineError) as ctx_rdd:
                        verify_oracle(
                            method="rdd_sharp", frame=df,
                            spec={"dependentVar": "y", "runningVar": "x", "cutoff": bad_num},
                            result_raw=rdd_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof,
                        )
                    self.assertEqual(ctx_rdd.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(ctx_rdd.exception.field, "spec.rdd_sharp.cutoff")

            # 4) 0-row empty DataFrame on did2s raises EngineError("INVALID_ARGUMENT") instead of ValueError (Gap 4)
            empty_df = df.iloc[0:0].copy()
            with self.assertRaises(EngineError) as ctx_empty:
                verify_oracle(
                    method="did2s", frame=empty_df,
                    spec={"dependentVar": "y", "treatmentVar": "t", "entityVar": "ent", "timeVar": "yr", "relativeTimeVar": "rel", "clusterVar": "cl", "referencePeriod": -1.0},
                    result_raw=_doc({"rowsUsed": 0, "referencePeriod": -1.0, "clusterCounts": {"cl": 0}, "coefficients": []}),
                    verification_id=vid, source_meta=sm_meta, sample_proof={**proof, "physicalCount": 0, "statisticalNobs": 0},
                )
            self.assertEqual(ctx_empty.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx_empty.exception.field, "sample.empty")

            # 5) free_ols unitVar rejection & explicit dependent/dependentVar non-empty str guards (Gap 5)
            with self.assertRaises(EngineError) as ctx_uv:
                verify_oracle(method="free_ols", frame=df, spec={"dependent": "y", "unitVar": "ent"}, result_raw=free_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
            self.assertEqual(ctx_uv.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(ctx_uv.exception.field, "spec.free_ols.unitVar")

            for dep_key in ("dependent", "dependentVar"):
                for bad_dep in ("", "   ", 123, None):
                    with self.subTest(dep_key=dep_key, bad_dep=bad_dep):
                        with self.assertRaises(EngineError) as ctx_bad_dep:
                            verify_oracle(method="free_ols", frame=df, spec={dep_key: bad_dep}, result_raw=free_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                        self.assertEqual(ctx_bad_dep.exception.code, "INVALID_ARGUMENT")
                        self.assertEqual(ctx_bad_dep.exception.field, f"spec.free_ols.{dep_key}")

    def test_tier5_free_ols_missing_both_dependent_keys_and_did2s_bad_timing_strings(self):
        rng = np.random.default_rng(2027)
        n = 40
        x = rng.normal(size=n)
        t = np.array([0] * 20 + [1] * 20)
        y = 1.0 + 2.0 * x + 0.5 * t + rng.normal(scale=0.1, size=n)
        ident = make_read_identity("a" * 64, {"format": "csv"}, range(1, n + 1))
        df_ols = pd.DataFrame({"y": y, "x": x, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        fit = fit_statsmodels_ols("y ~ x", df_ols, components=[("row_id", "tbl", ident["namespace"])])

        df_did = pd.DataFrame({
            "y": y,
            "d": t,
            "ent": np.repeat(np.arange(10), 4),
            "yr": np.tile(np.arange(4), 10),
            "rel": np.tile(np.array([-2.0, -1.0, 0.0, 1.0]), 10),
            "cl": np.repeat(np.arange(5), 8),
        })
        did_spec = {
            "dependentVar": "y", "treatmentVar": "d",
            "entityVar": "ent", "timeVar": "yr",
            "relativeTimeVar": "rel", "clusterVar": "cl",
            "covariates": [], "referencePeriod": -1.0,
        }
        did_raw = _doc({"rowsUsed": n, "referencePeriod": -1.0, "clusterCounts": {"cl": 5}, "coefficients": [], "primary": {}})

        cache = ENGINE.parent / ".cache"
        cache.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            rec = save_result(fit, Path(tmp) / "free.json", data=df_ols, csv_table=False)
            self.assertEqual(rec["dependent"], "y")
            free_raw = _doc(rec)
            vid = str(uuid4())
            sm_meta = {"workspaceId": str(uuid4()), "threadId": str(uuid4()), "runId": str(uuid4()), "specId": "1" * 16, "inputSHA256": "a" * 64, "resultSHA256": "b" * 64, "specSHA256": "c" * 64}
            proof = {"physicalCount": n, "statisticalNobs": n, "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64}

            # 1) free_ols must reject spec omitting both dependent and dependentVar (parity with verifications.ts:410)
            for omitted_spec in ({}, {"explanatory": ["x"]}):
                with self.subTest(omitted_spec=omitted_spec):
                    with self.assertRaises(EngineError) as ctx_omitted:
                        verify_oracle(method="free_ols", frame=df_ols, spec=omitted_spec, result_raw=free_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                    self.assertEqual(ctx_omitted.exception.code, "INVALID_ARGUMENT")
                    self.assertEqual(ctx_omitted.exception.field, "spec.free_ols.dependent")

            # 2) did2s with non-numeric string in treatmentVar or relativeTimeVar must cleanly return timing_invalid
            for bad_col, bad_val in (("d", "bad"), ("rel", "bad"), ("yr", "2020q1")):
                with self.subTest(bad_col=bad_col, bad_val=bad_val):
                    df_bad = df_did.copy()
                    df_bad[bad_col] = df_bad[bad_col].astype(object)
                    df_bad.loc[0, bad_col] = bad_val
                    rep = verify_oracle(method="did2s", frame=df_bad, spec=did_spec, result_raw=did_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
                    self.assertEqual(rep["executionOutcome"], "completed")
                    timing_item = next(i for i in rep["items"] if i["name"] == "did2s_timing_contract")
                    self.assertEqual(timing_item["status"], "different")
                    self.assertIs(timing_item["observed"], False)

            # 3) did2s with valid numeric timing but missing referencePeriod still returns timing_invalid
            rep_ref = verify_oracle(method="did2s", frame=df_did, spec={**did_spec, "referencePeriod": 999.0}, result_raw=did_raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof)
            self.assertEqual(rep_ref["executionOutcome"], "completed")
            self.assertEqual(next(i for i in rep_ref["items"] if i["name"] == "did2s_timing_contract")["status"], "different")

            # 4) End-to-end verification_cli.py oracle subprocess verification for both fixes
            def _run_cli_case(tag: str, method: str, frame_in: pd.DataFrame, spec_in: dict, res_in: bytes):
                case_dir = Path(tmp) / tag
                wid_c, vid_c, tid_c, rid_c = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
                w = case_dir / wid_c
                inp = w / "inputs/.ks-verifications" / vid_c
                job = w / "repro" / f"verification-{vid_c}"
                job.mkdir(parents=True)
                verifier = inp / "verifier"
                for p in ENGINE.rglob("*"):
                    if p.is_file() and ((p.suffix == ".py" and "src" in p.relative_to(ENGINE).parts) or p.name in ("requirements.lock", "pyproject.toml")):
                        _write_ro(verifier / p.relative_to(ENGINE), p.read_bytes())
                data_bytes = frame_in.to_csv(index=False).encode("utf-8")
                spec_bytes = _doc(spec_in)
                _write_ro(inp / "source/data.csv", data_bytes)
                _write_ro(inp / "source/result.json", res_in)
                _write_ro(inp / "source/spec.json", spec_bytes)
                req = {
                    "schema": "killstata_oracle_verification_request", "version": 1,
                    "verificationId": vid_c, "workspaceId": wid_c, "threadId": tid_c, "runId": rid_c,
                    "specId": "1" * 16, "method": method, "checks": [],
                    "source": {
                        "data": {"path": "data.csv", "sha256": _sha(data_bytes), "bytes": len(data_bytes)},
                        "sample": None,
                        "result": {"path": "result.json", "sha256": _sha(res_in), "bytes": len(res_in)},
                        "spec": {"path": "spec.json", "sha256": _sha(spec_bytes), "bytes": len(spec_bytes)},
                    },
                    "verifier": _inventory(verifier),
                }
                req_file = inp / "request.json"
                _write_ro(req_file, _doc(req))
                runtime = job / "runtime"
                for d in ("home", "tmp", "mpl", "jit"):
                    (runtime / d).mkdir(parents=True, exist_ok=True)
                env = os.environ.copy()
                env.update(
                    PYTHONDONTWRITEBYTECODE="1", PYTHONHASHSEED="0",
                    PYTHONPATH=str(verifier / "src"),
                    HOME=str(runtime / "home"), TMPDIR=str(runtime / "tmp"),
                    MPLCONFIGDIR=str(runtime / "mpl"), XDG_CACHE_HOME=str(runtime / "jit"),
                )
                cli = verifier / "src/killstata_econometrics_engine/verification_cli.py"
                proc = subprocess.run([sys.executable, "-P", str(cli), "oracle", "--request", str(req_file)], env=env, capture_output=True, text=True, timeout=60)
                return proc, job / "report.json"

            proc_free, _ = _run_cli_case("cli_free_omitted", "free_ols", df_ols, {}, free_raw)
            self.assertEqual(proc_free.returncode, 2, proc_free.stdout + proc_free.stderr)
            self.assertEqual(json.loads(proc_free.stdout.splitlines()[1]), {"error": {"code": "VERIFICATION_FAILED"}})

            for bad_col in ("d", "rel"):
                df_cli_did = df_did.copy()
                df_cli_did[bad_col] = df_cli_did[bad_col].astype(object)
                df_cli_did.loc[0, bad_col] = "bad"
                proc_did, rep_path = _run_cli_case(f"cli_did_{bad_col}", "did2s", df_cli_did, did_spec, did_raw)
                self.assertEqual(proc_did.returncode, 0, proc_did.stdout + proc_did.stderr)
                rep_doc = json.loads(rep_path.read_text(encoding="utf-8"))
                self.assertEqual(rep_doc["executionOutcome"], "completed")
                self.assertEqual(next(i for i in rep_doc["items"] if i["name"] == "did2s_timing_contract")["status"], "different")

    def test_tier5_iv_2sls_and_iv_test_residual_df_exhaustion_guards(self):
        cache = ENGINE.parent / ".cache"
        cache.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            tmp_path = Path(tmp)

            def _run_cli_case(tag: str, method: str, frame_in: pd.DataFrame, spec_in: dict, res_in: bytes):
                case_dir = tmp_path / tag
                wid_c, vid_c, tid_c, rid_c = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
                w = case_dir / wid_c
                inp = w / "inputs/.ks-verifications" / vid_c
                job = w / "repro" / f"verification-{vid_c}"
                job.mkdir(parents=True)
                verifier = inp / "verifier"
                for p in ENGINE.rglob("*"):
                    if p.is_file() and ((p.suffix == ".py" and "src" in p.relative_to(ENGINE).parts) or p.name in ("requirements.lock", "pyproject.toml")):
                        _write_ro(verifier / p.relative_to(ENGINE), p.read_bytes())
                data_bytes = frame_in.to_csv(index=False).encode("utf-8")
                spec_bytes = _doc(spec_in)
                _write_ro(inp / "source/data.csv", data_bytes)
                _write_ro(inp / "source/result.json", res_in)
                _write_ro(inp / "source/spec.json", spec_bytes)
                req = {
                    "schema": "killstata_oracle_verification_request", "version": 1,
                    "verificationId": vid_c, "workspaceId": wid_c, "threadId": tid_c, "runId": rid_c,
                    "specId": "1" * 16, "method": method, "checks": [],
                    "source": {
                        "data": {"path": "data.csv", "sha256": _sha(data_bytes), "bytes": len(data_bytes)},
                        "sample": None,
                        "result": {"path": "result.json", "sha256": _sha(res_in), "bytes": len(res_in)},
                        "spec": {"path": "spec.json", "sha256": _sha(spec_bytes), "bytes": len(spec_bytes)},
                    },
                    "verifier": _inventory(verifier),
                }
                req_file = inp / "request.json"
                _write_ro(req_file, _doc(req))
                runtime = job / "runtime"
                for d in ("home", "tmp", "mpl", "jit"):
                    (runtime / d).mkdir(parents=True, exist_ok=True)
                env = os.environ.copy()
                env.update(
                    PYTHONDONTWRITEBYTECODE="1", PYTHONHASHSEED="0",
                    PYTHONPATH=str(verifier / "src"),
                    HOME=str(runtime / "home"), TMPDIR=str(runtime / "tmp"),
                    MPLCONFIGDIR=str(runtime / "mpl"), XDG_CACHE_HOME=str(runtime / "jit"),
                )
                cli = verifier / "src/killstata_econometrics_engine/verification_cli.py"
                proc = subprocess.run([sys.executable, "-P", str(cli), "oracle", "--request", str(req_file)], env=env, capture_output=True, text=True, timeout=60)
                return proc, job / "report.json"

            # 1) End-to-end df5_m4 (n=5, m=4, struct_x.shape[1]=5, q=1, covariance="unadjusted")
            df5 = pd.DataFrame({
                "y": [1.0, 2.3, 3.1, 4.7, 5.2],
                "d": [0.5, 1.2, 1.8, 2.4, 3.1],
                "z": [1.0, 2.1, 2.9, 4.2, 5.0],
                "x1": [0.1, 0.4, 0.2, 0.9, 0.3],
                "x2": [1.2, 0.3, 1.5, 0.7, 2.1],
            })
            csv5 = tmp_path / "df5_m4.csv"
            df5.to_csv(csv5, index=False)
            spec5_unadj = {
                "dependentVar": "y", "treatmentVar": "d",
                "covariates": ["x1", "x2"], "instrumentVars": ["z"],
                "covariance": "unadjusted",
            }
            obs5 = _execute("iv_2sls", csv5, {**spec5_unadj, "instrumentJustification": "small sample test"}, tmp_path / "exec_df5")
            raw5 = Path(obs5["resultPath"]).read_bytes()
            vid5, dec5, sm5, pr5, _ = _meta_and_proof(df5, "iv_2sls", spec5_unadj, raw5, _sha(csv5.read_bytes()))
            rep5 = verify_oracle(
                method="iv_2sls", frame=dec5, spec=spec5_unadj, result_raw=raw5,
                verification_id=vid5, source_meta=sm5, sample_proof=pr5,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
            self.assertEqual(rep5["executionOutcome"], "completed")
            self.assertTrue(all(i["status"] == "matched" for i in rep5["items"] if i["scope"] in ("identity", "coefficient", "inference", "invariant")), rep5["items"])
            diags5 = {d["name"]: d for d in rep5["diagnostics"]}
            self.assertEqual(diags5["weak_instrument"]["status"], "matched")
            self.assertIsNotNone(diags5["weak_instrument"]["statistic"])
            self.assertEqual(diags5["endogeneity_durbin"]["status"], "unknown")
            self.assertEqual(diags5["endogeneity_durbin"]["reason"], "insufficient_residual_df")
            self.assertIsNone(diags5["endogeneity_durbin"]["statistic"])
            self.assertIsNone(diags5["endogeneity_durbin"]["p"])

            proc5, rep5_path = _run_cli_case("cli_df5_iv2sls", "iv_2sls", df5, spec5_unadj, raw5)
            self.assertEqual(proc5.returncode, 0, proc5.stdout + proc5.stderr)
            doc5 = json.loads(rep5_path.read_text(encoding="utf-8"))
            self.assertEqual(doc5["executionOutcome"], "completed")
            self.assertEqual(next(d for d in doc5["diagnostics"] if d["name"] == "endogeneity_durbin")["status"], "unknown")
            self.assertEqual(next(d for d in doc5["diagnostics"] if d["name"] == "endogeneity_durbin")["reason"], "insufficient_residual_df")

            for cov5 in ("unadjusted", "robust"):
                spec5_t = {**spec5_unadj, "covariance": cov5}
                obs5_t_raw = _doc({"rowsUsed": 5, "covariance": cov5, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
                v5t, d5t, sm5t, pr5t, _ = _meta_and_proof(df5, "iv_test", spec5_t, obs5_t_raw, _sha(f"df5_t_{cov5}".encode()))
                rep5_t = verify_oracle(method="iv_test", frame=d5t, spec=spec5_t, result_raw=obs5_t_raw, verification_id=v5t, source_meta=sm5t, sample_proof=pr5t)
                self.assertEqual(rep5_t["executionOutcome"], "completed")
                diags5t = {d["name"]: d for d in rep5_t["diagnostics"]}
                self.assertEqual(diags5t["weak_instrument"]["status"], "matched")
                self.assertEqual(diags5t["endogeneity_wooldridge"]["status"], "unknown")
                self.assertEqual(diags5t["endogeneity_wooldridge"]["reason"], "insufficient_residual_df")
                self.assertIsNone(diags5t["endogeneity_wooldridge"]["statistic"])
                woold_item = next(i for i in rep5_t["items"] if i["name"] == "endogeneity_wooldridge_stat")
                self.assertEqual(woold_item["status"], "unknown")
                self.assertEqual(woold_item["reason"], "insufficient_residual_df")

            # 2) Saturated n_obs == m (n=2, m=2, q=1) for both iv_2sls and iv_test (unadjusted & robust) + CLI
            df2 = pd.DataFrame({"y": [1.0, 3.0], "d": [0.5, 1.5], "z": [1.0, 2.0]})
            raw2_2sls = _doc({
                "rowsUsed": 2,
                "coefficients": [
                    {"term": "const", "estimate": 0.0, "stdError": 0.0},
                    {"term": "d", "estimate": 2.0, "stdError": 0.0},
                ],
            })
            raw2_test = _doc({"rowsUsed": 2, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
            for cov2 in ("unadjusted", "robust"):
                spec2 = {"dependentVar": "y", "treatmentVar": "d", "covariates": [], "instrumentVars": ["z"], "covariance": cov2}
                v2s, d2s, sm2s, pr2s, _ = _meta_and_proof(df2, "iv_2sls", spec2, raw2_2sls, _sha(f"df2_2sls_{cov2}".encode()))
                rep2_s = verify_oracle(
                    method="iv_2sls", frame=d2s, spec=spec2, result_raw=raw2_2sls,
                    verification_id=v2s, source_meta=sm2s, sample_proof=pr2s,
                    checks=("row_permutation", "irrelevant_column", "ols_scale"),
                )
                self.assertEqual(rep2_s["executionOutcome"], "completed")
                items2_s = {i["name"]: i for i in rep2_s["items"]}
                self.assertEqual(items2_s["physical_count"]["status"], "matched")
                self.assertTrue(all(i["status"] == "matched" for i in rep2_s["items"] if i["scope"] == "coefficient"), rep2_s["items"])
                for iname in ("first_stage_stat", "first_stage_p", "first_stage_dist"):
                    self.assertEqual(items2_s[iname]["status"], "unknown")
                    self.assertEqual(items2_s[iname]["reason"], "insufficient_residual_df")
                diags2_s = {d["name"]: d for d in rep2_s["diagnostics"]}
                for dname in ("weak_instrument", "endogeneity_durbin"):
                    self.assertEqual(diags2_s[dname]["status"], "unknown")
                    self.assertEqual(diags2_s[dname]["reason"], "insufficient_residual_df")
                    self.assertIsNone(diags2_s[dname]["statistic"])
                    self.assertIsNone(diags2_s[dname]["p"])
                inv2 = {i["name"]: i for i in rep2_s["items"] if i["scope"] == "invariant"}
                self.assertEqual(inv2["row_permutation"]["status"], "matched")
                self.assertEqual(inv2["irrelevant_column"]["status"], "matched")
                self.assertEqual(inv2["ols_scale"]["status"], "unknown")
                self.assertEqual(inv2["ols_scale"]["reason"], "reference_test_statistics_unavailable")

                v2t, d2t, sm2t, pr2t, _ = _meta_and_proof(df2, "iv_test", spec2, raw2_test, _sha(f"df2_test_{cov2}".encode()))
                rep2_t = verify_oracle(method="iv_test", frame=d2t, spec=spec2, result_raw=raw2_test, verification_id=v2t, source_meta=sm2t, sample_proof=pr2t)
                self.assertEqual(rep2_t["executionOutcome"], "completed")
                diags2_t = {d["name"]: d for d in rep2_t["diagnostics"]}
                for dname in ("weak_instrument", "endogeneity_wooldridge"):
                    self.assertEqual(diags2_t[dname]["status"], "unknown")
                    self.assertEqual(diags2_t[dname]["reason"], "insufficient_residual_df")
                    self.assertIsNone(diags2_t[dname]["statistic"])
                    self.assertIsNone(diags2_t[dname]["p"])
                items2_t = {i["name"]: i for i in rep2_t["items"]}
                for iname in ("first_stage_stat", "first_stage_p", "first_stage_dist", "endogeneity_wooldridge_stat"):
                    self.assertEqual(items2_t[iname]["status"], "unknown")
                    self.assertEqual(items2_t[iname]["reason"], "insufficient_residual_df")

            spec2_unadj = {"dependentVar": "y", "treatmentVar": "d", "covariates": [], "instrumentVars": ["z"], "covariance": "unadjusted"}
            proc2_s, rep2_s_path = _run_cli_case("cli_df2_iv2sls", "iv_2sls", df2, spec2_unadj, raw2_2sls)
            self.assertEqual(proc2_s.returncode, 0, proc2_s.stdout + proc2_s.stderr)
            doc2_s = json.loads(rep2_s_path.read_text(encoding="utf-8"))
            self.assertEqual(doc2_s["executionOutcome"], "completed")
            for dname in ("weak_instrument", "endogeneity_durbin"):
                diag = next(d for d in doc2_s["diagnostics"] if d["name"] == dname)
                self.assertEqual(diag["status"], "unknown")
                self.assertEqual(diag["reason"], "insufficient_residual_df")

            proc2_t, rep2_t_path = _run_cli_case("cli_df2_ivtest", "iv_test", df2, spec2_unadj, raw2_test)
            self.assertEqual(proc2_t.returncode, 0, proc2_t.stdout + proc2_t.stderr)
            doc2_t = json.loads(rep2_t_path.read_text(encoding="utf-8"))
            self.assertEqual(doc2_t["executionOutcome"], "completed")
            for dname in ("weak_instrument", "endogeneity_wooldridge"):
                diag = next(d for d in doc2_t["diagnostics"] if d["name"] == dname)
                self.assertEqual(diag["status"], "unknown")
                self.assertEqual(diag["reason"], "insufficient_residual_df")

    def test_tier5_iv_2sls_overidentified_first_stage_saturated_guards(self):
        cache = ENGINE.parent / ".cache"
        cache.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            tmp_path = Path(tmp)
            cases = [
                (
                    "q3_covs1",
                    pd.DataFrame({
                        "y": [1.0, 2.3, 3.1, 4.7, 5.2],
                        "d": [0.5, 1.2, 1.8, 2.4, 3.1],
                        "x1": [0.1, 0.4, 0.2, 0.9, 0.3],
                        "z1": [1.0, 2.1, 2.9, 4.2, 5.0],
                        "z2": [1.2, 0.3, 1.5, 0.7, 2.1],
                        "z3": [0.5, 1.8, 0.4, 2.3, 1.1],
                    }),
                    ["x1"],
                    ["z1", "z2", "z3"],
                ),
                (
                    "q4_covs0",
                    pd.DataFrame({
                        "y": [1.1, 2.5, 3.0, 4.4, 5.8],
                        "d": [0.6, 1.1, 1.9, 2.3, 3.2],
                        "z1": [1.0, 2.0, 3.1, 4.0, 5.2],
                        "z2": [0.4, 1.5, 0.7, 2.2, 1.0],
                        "z3": [1.3, 0.2, 1.7, 0.8, 2.5],
                        "z4": [0.9, 2.1, 1.4, 0.5, 1.9],
                    }),
                    [],
                    ["z1", "z2", "z3", "z4"],
                ),
            ]
            for tag, df_case, covs, instrs in cases:
                csv_path = tmp_path / f"{tag}.csv"
                df_case.to_csv(csv_path, index=False)
                csv_sha = _sha(csv_path.read_bytes())
                for cov in ("unadjusted", "robust"):
                    spec_2sls = {
                        "dependentVar": "y",
                        "treatmentVar": "d",
                        "covariates": covs,
                        "instrumentVars": instrs,
                        "covariance": cov,
                    }
                    obs_2sls = _execute("iv_2sls", csv_path, {**spec_2sls, "instrumentJustification": "overid small sample"}, tmp_path / f"exec_{tag}_{cov}")
                    raw_2sls = Path(obs_2sls["resultPath"]).read_bytes()
                    vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df_case, "iv_2sls", spec_2sls, raw_2sls, csv_sha)
                    with warnings.catch_warnings(record=True) as caught_s:
                        warnings.simplefilter("always")
                        rep_s = verify_oracle(
                            method="iv_2sls",
                            frame=dec_s,
                            spec=spec_2sls,
                            result_raw=raw_2sls,
                            verification_id=vid_s,
                            source_meta=sm_s,
                            sample_proof=pr_s,
                            checks=("row_permutation", "irrelevant_column", "ols_scale"),
                        )
                    self.assertFalse(
                        any("SingularMatrixWarning" in str(w.category) for w in caught_s),
                        f"{tag}/{cov} iv_2sls warnings: {[str(w.message) for w in caught_s]}",
                    )
                    self.assertEqual(rep_s["executionOutcome"], "completed")
                    diags_s = {d["name"]: d for d in rep_s["diagnostics"]}
                    for dname in ("weak_instrument", "endogeneity_durbin"):
                        self.assertEqual(diags_s[dname]["status"], "unknown", (tag, cov, dname, diags_s[dname]))
                        self.assertEqual(diags_s[dname]["reason"], "insufficient_residual_df", (tag, cov, dname, diags_s[dname]))
                        self.assertIsNone(diags_s[dname]["statistic"])
                        self.assertIsNone(diags_s[dname]["p"])
                    inv_s = {i["name"]: i for i in rep_s["items"] if i["scope"] == "invariant"}
                    for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                        self.assertEqual(inv_s[cname]["status"], "matched", (tag, cov, cname, inv_s[cname]))

                    raw_test = _doc({"rowsUsed": len(df_case), "covariance": cov, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
                    vid_t, dec_t, sm_t, pr_t, _ = _meta_and_proof(df_case, "iv_test", spec_2sls, raw_test, _sha(f"{tag}_test_{cov}".encode()))
                    with warnings.catch_warnings(record=True) as caught_t:
                        warnings.simplefilter("always")
                        rep_t = verify_oracle(
                            method="iv_test",
                            frame=dec_t,
                            spec=spec_2sls,
                            result_raw=raw_test,
                            verification_id=vid_t,
                            source_meta=sm_t,
                            sample_proof=pr_t,
                            checks=("row_permutation", "irrelevant_column", "ols_scale"),
                        )
                    self.assertFalse(
                        any("SingularMatrixWarning" in str(w.category) for w in caught_t),
                        f"{tag}/{cov} iv_test warnings: {[str(w.message) for w in caught_t]}",
                    )
                    self.assertEqual(rep_t["executionOutcome"], "completed")
                    diags_t = {d["name"]: d for d in rep_t["diagnostics"]}
                    for dname in ("weak_instrument", "endogeneity_wooldridge"):
                        self.assertEqual(diags_t[dname]["status"], "unknown", (tag, cov, dname, diags_t[dname]))
                        self.assertEqual(diags_t[dname]["reason"], "insufficient_residual_df", (tag, cov, dname, diags_t[dname]))
                        self.assertIsNone(diags_t[dname]["statistic"])
                        self.assertIsNone(diags_t[dname]["p"])
                    items_t = {i["name"]: i for i in rep_t["items"]}
                    for iname in ("first_stage_stat", "first_stage_p", "first_stage_dist", "endogeneity_wooldridge_stat"):
                        self.assertEqual(items_t[iname]["status"], "unknown", (tag, cov, iname, items_t[iname]))
                        self.assertEqual(items_t[iname]["reason"], "insufficient_residual_df", (tag, cov, iname, items_t[iname]))
                    inv_t = {i["name"]: i for i in rep_t["items"] if i["scope"] == "invariant"}
                    for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                        self.assertEqual(inv_t[cname]["status"], "matched", (tag, cov, cname, inv_t[cname]))

    def test_tier5_iv_2sls_elementwise_finiteness_parity_and_non_masking(self):
        from killstata_econometrics_engine import verification_oracles as vo

        df_norm = pd.DataFrame({
            "y": [1.0, 2.3, 3.1, 4.7, 5.2, 6.1, 7.0, 8.2],
            "d": [0.5, 1.2, 1.8, 2.4, 3.1, 3.5, 4.0, 4.6],
            "x1": [0.1, 0.4, 0.2, 0.9, 0.3, 0.7, 0.5, 0.8],
            "z1": [1.0, 2.1, 2.9, 4.2, 5.0, 5.9, 6.8, 7.9],
            "z2": [1.2, 0.3, 1.5, 0.7, 2.1, 1.0, 2.4, 1.6],
        })
        spec = {
            "dependentVar": "y",
            "treatmentVar": "d",
            "covariates": ["x1"],
            "instrumentVars": ["z1", "z2"],
            "covariance": "robust",
        }
        raw = _doc({"rowsUsed": len(df_norm), "coefficients": []})
        vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_norm, "iv_2sls", spec, raw, _sha(b"finiteness_parity"))

        real_fit = vo._fit_iv_2sls

        def _make_mixed(base_res: dict, z_arr: np.ndarray, p_arr: np.ndarray, *, scale_treat: float = 1.0) -> dict:
            out = dict(base_res)
            factor = np.array([1.0, 1.0, 1.0 / scale_treat], dtype=float)
            out["beta"] = base_res["beta"] * factor
            out["cov"] = base_res["cov"] * np.outer(factor, factor)
            out["z_stat"] = z_arr.copy()
            out["p_val"] = p_arr.copy()
            return out

        # 1) Mixed finite/non-finite (one se==0, others finite) matching across base and variant -> matched
        base_fit = real_fit(dec, "y", "d", ["x1"], ["z1", "z2"], "robust", vo._ORACLE_POLICIES["builtin-iv-2sls-v1"])
        z_mixed = np.array([np.nan, 2.5, -1.8])
        p_mixed = np.array([np.nan, 0.012, 0.072])
        with patch.object(vo, "_fit_iv_2sls", side_effect=[_make_mixed(base_fit, z_mixed, p_mixed), _make_mixed(base_fit, z_mixed, p_mixed, scale_treat=2.0)]):
            rep_match = verify_oracle(method="iv_2sls", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_m, sample_proof=pr_m, checks=("ols_scale",))
        self.assertEqual(next(i for i in rep_match["items"] if i["name"] == "ols_scale")["status"], "matched")

        # 2) Finite entry differs even when element 0 is nan -> different (not masked!)
        z_diff = np.array([np.nan, 9.9, -1.8])
        with patch.object(vo, "_fit_iv_2sls", side_effect=[_make_mixed(base_fit, z_mixed, p_mixed), _make_mixed(base_fit, z_diff, p_mixed)]):
            rep_diff = verify_oracle(method="iv_2sls", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_m, sample_proof=pr_m, checks=("row_permutation",))
        self.assertEqual(next(i for i in rep_diff["items"] if i["name"] == "row_permutation")["status"], "different")

        # 3) Elementwise finiteness position mismatch -> different
        z_swap = np.array([2.5, np.nan, -1.8])
        with patch.object(vo, "_fit_iv_2sls", side_effect=[_make_mixed(base_fit, z_mixed, p_mixed), _make_mixed(base_fit, z_swap, p_mixed)]):
            rep_pos = verify_oracle(method="iv_2sls", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_m, sample_proof=pr_m, checks=("row_permutation",))
        self.assertEqual(next(i for i in rep_pos["items"] if i["name"] == "row_permutation")["status"], "different")

        # 4) All-non-finite z_stat/p_val on ols_scale -> unknown/reference_test_statistics_unavailable
        z_nan = np.full(3, np.nan)
        p_nan = np.full(3, np.nan)
        with patch.object(vo, "_fit_iv_2sls", side_effect=[_make_mixed(base_fit, z_nan, p_nan), _make_mixed(base_fit, z_nan, p_nan, scale_treat=2.0)]):
            rep_all_nan = verify_oracle(method="iv_2sls", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_m, sample_proof=pr_m, checks=("ols_scale",))
        item_nan = next(i for i in rep_all_nan["items"] if i["name"] == "ols_scale")
        self.assertEqual(item_nan["status"], "unknown")
        self.assertEqual(item_nan["reason"], "reference_test_statistics_unavailable")

    def test_tier5_iv_2sls_ols_scale_checks_beta_cov_before_unavailable_stats(self):
        from killstata_econometrics_engine import verification_oracles as vo

        df_norm = pd.DataFrame({
            "y": [1.0, 2.3, 3.1, 4.7, 5.2, 6.1, 7.0, 8.2],
            "d": [0.5, 1.2, 1.8, 2.4, 3.1, 3.5, 4.0, 4.6],
            "x1": [0.1, 0.4, 0.2, 0.9, 0.3, 0.7, 0.5, 0.8],
            "z1": [1.0, 2.1, 2.9, 4.2, 5.0, 5.9, 6.8, 7.9],
            "z2": [1.2, 0.3, 1.5, 0.7, 2.1, 1.0, 2.4, 1.6],
        })
        spec = {
            "dependentVar": "y",
            "treatmentVar": "d",
            "covariates": ["x1"],
            "instrumentVars": ["z1", "z2"],
            "covariance": "robust",
        }
        raw = _doc({"rowsUsed": len(df_norm), "coefficients": []})
        vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_norm, "iv_2sls", spec, raw, _sha(b"ols_scale_order"))
        base_fit = vo._fit_iv_2sls(dec, "y", "d", ["x1"], ["z1", "z2"], "robust", vo._ORACLE_POLICIES["builtin-iv-2sls-v1"])

        z_nan = np.full(3, np.nan)
        p_nan = np.full(3, np.nan)
        bad_var = dict(base_fit)
        bad_var["beta"] = base_fit["beta"] + 0.5
        bad_var["cov"] = base_fit["cov"].copy()
        bad_var["z_stat"] = z_nan.copy()
        bad_var["p_val"] = p_nan.copy()
        base_nan = dict(base_fit)
        base_nan["z_stat"] = z_nan.copy()
        base_nan["p_val"] = p_nan.copy()

        with patch.object(vo, "_fit_iv_2sls", side_effect=[base_nan, bad_var]):
            rep = verify_oracle(method="iv_2sls", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_m, sample_proof=pr_m, checks=("ols_scale",))
        item = next(i for i in rep["items"] if i["name"] == "ols_scale")
        self.assertEqual(item["status"], "different")

    def test_tier5_iv_2sls_first_stage_collinear_d_in_span_z(self):
        cases = [
            (
                "d_eq_z1_q2",
                pd.DataFrame({
                    "y": [1.2, 2.1, 3.8, 4.4, 5.9, 6.2, 7.5, 8.9],
                    "x1": [0.2, 0.8, 0.1, 0.9, 0.4, 0.7, 0.3, 0.6],
                    "z1": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0],
                    "z2": [0.5, 1.7, 0.9, 2.4, 1.3, 2.8, 1.1, 3.2],
                }),
                lambda d: d["z1"],
                ["x1"],
                ["z1", "z2"],
            ),
            (
                "linear_combo_q1",
                pd.DataFrame({
                    "y": [1.0, 2.2, 4.1, 5.0, 7.2, 8.1],
                    "x1": [1.0, 2.0, 1.0, 2.0, 1.0, 2.0],
                    "z1": [0.0, 1.0, 3.0, 4.0, 6.0, 7.0],
                }),
                lambda d: 0.7 * d["x1"] + 0.7 * d["z1"] + 0.7,
                ["x1"],
                ["z1"],
            ),
            (
                "linear_combo_q3",
                pd.DataFrame({
                    "y": [1.5, 2.4, 3.1, 4.8, 5.5, 6.7, 7.2, 8.6, 9.1, 10.3],
                    "x1": [0.1, 0.5, 0.2, 0.9, 0.4, 0.8, 0.3, 0.7, 0.6, 1.0],
                    "z1": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0],
                    "z2": [1.2, 0.4, 1.8, 0.6, 2.1, 0.9, 2.5, 1.1, 2.9, 1.4],
                    "z3": [0.3, 1.5, 0.7, 2.2, 1.1, 2.6, 0.8, 1.9, 1.4, 2.8],
                }),
                lambda d: 1.1 + 0.5 * d["x1"] + 0.3 * d["z1"] - 0.2 * d["z2"] + 0.4 * d["z3"],
                ["x1"],
                ["z1", "z2", "z3"],
            ),
        ]
        for tag, base_df, d_fn, covs, instrs in cases:
            df = base_df.copy()
            df["d"] = d_fn(df)
            for cov in ("unadjusted", "robust"):
                spec = {"dependentVar": "y", "treatmentVar": "d", "covariates": covs, "instrumentVars": instrs, "covariance": cov}
                raw_2sls = _doc({"rowsUsed": len(df), "covariance": cov, "coefficients": []})
                vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df, "iv_2sls", spec, raw_2sls, _sha(f"{tag}_s_{cov}".encode()))
                with warnings.catch_warnings(record=True) as caught_s:
                    warnings.simplefilter("always")
                    rep_s = verify_oracle(
                        method="iv_2sls", frame=dec_s, spec=spec, result_raw=raw_2sls,
                        verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s,
                        checks=("row_permutation", "irrelevant_column", "ols_scale"),
                    )
                self.assertFalse(
                    any("SingularMatrixWarning" in str(w.category) for w in caught_s),
                    f"{tag}/{cov} iv_2sls warnings: {[str(w.message) for w in caught_s]}",
                )
                durbin = next(d for d in rep_s["diagnostics"] if d["name"] == "endogeneity_durbin")
                self.assertEqual(durbin["status"], "unknown", (tag, cov, durbin))
                self.assertEqual(durbin["reason"], "statistic_unavailable", (tag, cov, durbin))
                self.assertIsNone(durbin["statistic"])
                self.assertIsNone(durbin["p"])
                inv_s = {i["name"]: i for i in rep_s["items"] if i["scope"] == "invariant"}
                for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                    self.assertEqual(inv_s[cname]["status"], "matched", (tag, cov, cname, inv_s[cname]))

                raw_test = _doc({"rowsUsed": len(df), "covariance": cov, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
                vid_t, dec_t, sm_t, pr_t, _ = _meta_and_proof(df, "iv_test", spec, raw_test, _sha(f"{tag}_t_{cov}".encode()))
                with warnings.catch_warnings(record=True) as caught_t:
                    warnings.simplefilter("always")
                    rep_t = verify_oracle(
                        method="iv_test", frame=dec_t, spec=spec, result_raw=raw_test,
                        verification_id=vid_t, source_meta=sm_t, sample_proof=pr_t,
                        checks=("row_permutation", "irrelevant_column", "ols_scale"),
                    )
                self.assertFalse(
                    any("SingularMatrixWarning" in str(w.category) for w in caught_t),
                    f"{tag}/{cov} iv_test warnings: {[str(w.message) for w in caught_t]}",
                )
                woold = next(d for d in rep_t["diagnostics"] if d["name"] == "endogeneity_wooldridge")
                self.assertEqual(woold["status"], "unknown", (tag, cov, woold))
                self.assertEqual(woold["reason"], "statistic_unavailable", (tag, cov, woold))
                self.assertIsNone(woold["statistic"])
                self.assertIsNone(woold["p"])
                woold_item = next(i for i in rep_t["items"] if i["name"] == "endogeneity_wooldridge_stat")
                self.assertEqual(woold_item["status"], "unknown")
                self.assertEqual(woold_item["reason"], "statistic_unavailable")
                inv_t = {i["name"]: i for i in rep_t["items"] if i["scope"] == "invariant"}
                for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                    self.assertEqual(inv_t[cname]["status"], "matched", (tag, cov, cname, inv_t[cname]))

    def test_tier5_iv_2sls_exact_second_stage_fit_zero_residual_guards(self):
        rng = np.random.default_rng(20261123)
        n = 12
        x1 = rng.normal(size=n)
        z1 = rng.normal(size=n)
        z2 = rng.normal(size=n)
        d = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
        for tag, y in (("y_2d", 2.0 * d), ("y_affine", 1.3 * d + 0.7 * x1 + 0.9)):
            df = pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": z2})
            for cov in ("unadjusted", "robust"):
                spec = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": cov}
                obs_coefs = [
                    {"term": "const", "estimate": 0.0 if tag == "y_2d" else 0.9, "stdError": 0.0},
                    {"term": "x1", "estimate": 0.0 if tag == "y_2d" else 0.7, "stdError": 0.0},
                    {"term": "d", "estimate": 2.0 if tag == "y_2d" else 1.3, "stdError": 0.0},
                ]
                raw_2sls = _doc({"rowsUsed": n, "covariance": cov, "coefficients": obs_coefs})
                vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df, "iv_2sls", spec, raw_2sls, _sha(f"{tag}_s_{cov}".encode()))
                rep_s = verify_oracle(
                    method="iv_2sls", frame=dec_s, spec=spec, result_raw=raw_2sls,
                    verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s,
                    checks=("row_permutation", "irrelevant_column", "ols_scale"),
                )
                items_s = {i["name"]: i for i in rep_s["items"]}
                for term in ("const", "x1", "d"):
                    self.assertEqual(items_s[f"coefficient:{term}"]["status"], "matched")
                    self.assertEqual(items_s[f"std_error:{term}"]["status"], "matched")
                    self.assertEqual(items_s[f"t:{term}"]["status"], "unknown")
                    self.assertEqual(items_s[f"t:{term}"]["reason"], "statistic_unavailable")
                    self.assertEqual(items_s[f"p:{term}"]["status"], "unknown")
                    self.assertEqual(items_s[f"p:{term}"]["reason"], "statistic_unavailable")
                inv_s = {i["name"]: i for i in rep_s["items"] if i["scope"] == "invariant"}
                self.assertEqual(inv_s["row_permutation"]["status"], "matched", (tag, cov, inv_s["row_permutation"]))
                self.assertEqual(inv_s["irrelevant_column"]["status"], "matched", (tag, cov, inv_s["irrelevant_column"]))
                self.assertEqual(inv_s["ols_scale"]["status"], "unknown", (tag, cov, inv_s["ols_scale"]))
                self.assertEqual(inv_s["ols_scale"]["reason"], "reference_test_statistics_unavailable")

                raw_test = _doc({"rowsUsed": n, "covariance": cov, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
                vid_t, dec_t, sm_t, pr_t, _ = _meta_and_proof(df, "iv_test", spec, raw_test, _sha(f"{tag}_t_{cov}".encode()))
                rep_t = verify_oracle(
                    method="iv_test", frame=dec_t, spec=spec, result_raw=raw_test,
                    verification_id=vid_t, source_meta=sm_t, sample_proof=pr_t,
                    checks=("row_permutation", "irrelevant_column", "ols_scale"),
                )
                sargan_diag = next(d for d in rep_t["diagnostics"] if d["name"] == "overid_sargan")
                self.assertEqual(sargan_diag["status"], "unknown", (tag, cov, sargan_diag))
                self.assertEqual(sargan_diag["reason"], "statistic_unavailable", (tag, cov, sargan_diag))
                self.assertIsNone(sargan_diag["statistic"])
                self.assertIsNone(sargan_diag["p"])
                sargan_item = next(i for i in rep_t["items"] if i["name"] == "overid_sargan_stat")
                self.assertEqual(sargan_item["status"], "unknown")
                self.assertEqual(sargan_item["reason"], "statistic_unavailable")
                inv_t = {i["name"]: i for i in rep_t["items"] if i["scope"] == "invariant"}
                self.assertEqual(inv_t["row_permutation"]["status"], "matched", (tag, cov, inv_t["row_permutation"]))
                self.assertEqual(inv_t["irrelevant_column"]["status"], "matched", (tag, cov, inv_t["irrelevant_column"]))
                self.assertEqual(inv_t["ols_scale"]["status"], "unknown", (tag, cov, inv_t["ols_scale"]))
                self.assertEqual(inv_t["ols_scale"]["reason"], "reference_test_statistics_unavailable")

        # Normal noisy sample (n=30, q=2) must remain completely unmasked
        n_noisy = 30
        x1_n = rng.normal(size=n_noisy)
        z1_n = rng.normal(size=n_noisy)
        z2_n = rng.normal(size=n_noisy)
        d_n = 0.6 * z1_n + 0.5 * z2_n + 0.3 * x1_n + rng.normal(scale=0.3, size=n_noisy)
        y_n = 1.5 + 2.0 * d_n - 0.6 * x1_n + rng.normal(scale=0.5, size=n_noisy)
        df_noisy = pd.DataFrame({"y": y_n, "d": d_n, "x1": x1_n, "z1": z1_n, "z2": z2_n})
        spec_n = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
        with tempfile.TemporaryDirectory() as tmp:
            csv_n = Path(tmp) / "noisy.csv"
            df_noisy.to_csv(csv_n, index=False)
            obs_n = _execute("iv_test", csv_n, spec_n, Path(tmp) / "exec_noisy")
            raw_n = Path(obs_n["resultPath"]).read_bytes()
            vid_n, dec_n, sm_n, pr_n, _ = _meta_and_proof(df_noisy, "iv_test", spec_n, raw_n, _sha(csv_n.read_bytes()))
            rep_n = verify_oracle(
                method="iv_test", frame=dec_n, spec=spec_n, result_raw=raw_n,
                verification_id=vid_n, source_meta=sm_n, sample_proof=pr_n,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
        sargan_n = next(d for d in rep_n["diagnostics"] if d["name"] == "overid_sargan")
        self.assertEqual(sargan_n["status"], "matched")
        self.assertIsNotNone(sargan_n["statistic"])
        inv_n = {i["name"]: i for i in rep_n["items"] if i["scope"] == "invariant"}
        for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
            self.assertEqual(inv_n[cname]["status"], "matched")

    def test_tier5_did_static_saturated_n_obs_le_k_guards(self):
        cases = [
            (
                "n4_covs0",
                pd.DataFrame({"y": [1.0, 2.0, 3.0, 5.0], "g": [0, 0, 1, 1], "p": [0, 1, 0, 1]}),
                [],
                [
                    {"term": "Intercept", "estimate": 1.0, "stdError": 0.0},
                    {"term": "g", "estimate": 2.0, "stdError": 0.0},
                    {"term": "p", "estimate": 1.0, "stdError": 0.0},
                    {"term": "g:p", "estimate": 1.0, "stdError": 0.0},
                ],
            ),
            (
                "n5_covs1",
                pd.DataFrame({"y": [1.0, 2.0, 3.0, 5.0, 6.5], "g": [0, 0, 1, 1, 1], "p": [0, 1, 0, 1, 1], "x1": [0.0, 0.0, 0.0, 0.0, 1.0]}),
                ["x1"],
                [
                    {"term": "Intercept", "estimate": 1.0, "stdError": 0.0},
                    {"term": "g", "estimate": 2.0, "stdError": 0.0},
                    {"term": "p", "estimate": 1.0, "stdError": 0.0},
                    {"term": "g:p", "estimate": 1.0, "stdError": 0.0},
                    {"term": "x1", "estimate": 1.5, "stdError": 0.0},
                ],
            ),
        ]
        for tag, df_sat, covs, obs_coefs in cases:
            for cov in ("iid", "HC1", "HC2", "HC3"):
                spec = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": covs, "covariance": cov}
                raw = _doc({"rowsUsed": len(df_sat), "covariance": cov, "coefficients": obs_coefs})
                vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_sat, "did_static", spec, raw, _sha(f"{tag}_{cov}".encode()))
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    rep = verify_oracle(
                        method="did_static", frame=dec, spec=spec, result_raw=raw,
                        verification_id=vid, source_meta=sm_m, sample_proof=pr_m,
                        checks=("row_permutation", "irrelevant_column", "ols_scale"),
                    )
                self.assertFalse(
                    any(issubclass(w.category, RuntimeWarning) for w in caught),
                    f"{tag}/{cov} warnings: {[str(w.message) for w in caught]}",
                )
                self.assertEqual(rep["executionOutcome"], "completed")
                items = {i["name"]: i for i in rep["items"]}
                for entry in obs_coefs:
                    term = entry["term"]
                    self.assertEqual(items[f"coefficient:{term}"]["status"], "matched")
                    if cov in ("iid", "HC1"):
                        self.assertEqual(items[f"std_error:{term}"]["status"], "matched")
                        for prefix in ("t", "p", "ci_low", "ci_high"):
                            self.assertEqual(items[f"{prefix}:{term}"]["status"], "unknown", (tag, cov, prefix, term, items[f"{prefix}:{term}"]))
                            self.assertEqual(items[f"{prefix}:{term}"]["reason"], "insufficient_residual_df", (tag, cov, prefix, term))
                    else:
                        for prefix in ("std_error", "t", "p", "ci_low", "ci_high"):
                            self.assertEqual(items[f"{prefix}:{term}"]["status"], "not_comparable")
                inv = {i["name"]: i for i in rep["items"] if i["scope"] == "invariant"}
                self.assertEqual(inv["row_permutation"]["status"], "matched", (tag, cov, inv["row_permutation"]))
                self.assertEqual(inv["irrelevant_column"]["status"], "matched", (tag, cov, inv["irrelevant_column"]))
                self.assertEqual(inv["ols_scale"]["status"], "not_applicable")

    def test_tier5_iv_2sls_shifted_scaled_and_tiny_scale_tolerances(self):
        # 1) Shifted/scaled regressors: N(0, 100^2) seed=13 & 30 seeds of N(500, 10^2) for d in span(Z) and y in span(X)
        cases = [("norm_0_100_s13", 13, 0.0, 100.0, 8)] + [
            (f"norm_500_10_s{s}", s, 500.0, 10.0, 12) for s in range(30)
        ]
        for tag, seed, loc, scale, n in cases:
            rng = np.random.default_rng(seed)
            x1 = rng.normal(loc, scale, size=n)
            z1 = rng.normal(loc, scale, size=n)
            z2 = rng.normal(loc, scale, size=n)
            d_col = 0.7 * x1 + 0.7 * z1 - 0.3 * z2 + 12.345
            y_col = 1.0 + 2.0 * d_col + 0.5 * x1 + rng.normal(scale=0.5, size=n)
            df1 = pd.DataFrame({"y": y_col, "d": d_col, "x1": x1, "z1": z1, "z2": z2})
            spec = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
            raw_s = _doc({"rowsUsed": n, "covariance": "robust", "coefficients": []})
            vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df1, "iv_2sls", spec, raw_s, _sha(f"b1_{tag}".encode()))
            rep_s = verify_oracle(
                method="iv_2sls", frame=dec_s, spec=spec, result_raw=raw_s,
                verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
            weak_s = next(d for d in rep_s["diagnostics"] if d["name"] == "weak_instrument")
            self.assertEqual(weak_s["status"], "unknown", (tag, weak_s))
            self.assertEqual(weak_s["reason"], "statistic_unavailable", (tag, weak_s))
            inv_s = {i["name"]: i for i in rep_s["items"] if i["scope"] == "invariant"}
            for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                self.assertEqual(inv_s[cname]["status"], "matched", (tag, cname, inv_s[cname]))

            if loc == 500.0:
                d_fit = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
                y_fit = 1.3 * d_fit + 0.7 * x1 + 12.345
                df2 = pd.DataFrame({"y": y_fit, "d": d_fit, "x1": x1, "z1": z1, "z2": z2})
                raw_t = _doc({"rowsUsed": n, "covariance": "robust", "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
                vid_t, dec_t, sm_t, pr_t, _ = _meta_and_proof(df2, "iv_test", spec, raw_t, _sha(f"b2_{tag}".encode()))
                rep_t = verify_oracle(
                    method="iv_test", frame=dec_t, spec=spec, result_raw=raw_t,
                    verification_id=vid_t, source_meta=sm_t, sample_proof=pr_t,
                    checks=("row_permutation", "irrelevant_column", "ols_scale"),
                )
                sargan_t = next(d for d in rep_t["diagnostics"] if d["name"] == "overid_sargan")
                self.assertEqual(sargan_t["status"], "unknown", (tag, sargan_t))
                self.assertEqual(sargan_t["reason"], "statistic_unavailable", (tag, sargan_t))
                inv_t = {i["name"]: i for i in rep_t["items"] if i["scope"] == "invariant"}
                self.assertEqual(inv_t["row_permutation"]["status"], "matched", (tag, inv_t["row_permutation"]))
                self.assertEqual(inv_t["irrelevant_column"]["status"], "matched", (tag, inv_t["irrelevant_column"]))
                self.assertEqual(inv_t["ols_scale"]["status"], "unknown", (tag, inv_t["ols_scale"]))

        # 2) Tiny scale d ~ 1e-14 with 7.3% orthogonal residual: ols_scale must be matched
        rng_edge = np.random.default_rng(42)
        n = 12
        x1 = rng_edge.normal(size=n)
        z1 = rng_edge.normal(size=n)
        z2 = rng_edge.normal(size=n)
        z_mat = np.column_stack([np.ones(n), x1, z1, z2])
        raw_v = rng_edge.normal(size=n)
        v_orth = raw_v - z_mat @ np.linalg.lstsq(z_mat, raw_v, rcond=None)[0]
        v_orth = v_orth / np.linalg.norm(v_orth) * (0.75 * np.finfo(float).eps * n)
        d_edge = (0.6 * z1 + 0.5 * z2 + 0.3 * x1) * 1e-14 + v_orth
        y_edge = 1.5 + 2.0e14 * d_edge + 0.4 * x1 + rng_edge.normal(scale=0.3, size=n)
        df_edge = pd.DataFrame({"y": y_edge, "d": d_edge, "x1": x1, "z1": z1, "z2": z2})
        for cov in ("unadjusted", "robust"):
            spec_e = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": cov}
            raw_e = _doc({"rowsUsed": n, "covariance": cov, "coefficients": []})
            vid_e, dec_e, sm_e, pr_e, _ = _meta_and_proof(df_edge, "iv_2sls", spec_e, raw_e, _sha(f"tiny_d_edge_{cov}".encode()))
            rep_e = verify_oracle(
                method="iv_2sls", frame=dec_e, spec=spec_e, result_raw=raw_e,
                verification_id=vid_e, source_meta=sm_e, sample_proof=pr_e,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
            weak_e = next(d for d in rep_e["diagnostics"] if d["name"] == "weak_instrument")
            self.assertEqual(weak_e["status"], "matched", (cov, weak_e))
            self.assertIsNotNone(weak_e["statistic"])
            inv_e = {i["name"]: i for i in rep_e["items"] if i["scope"] == "invariant"}
            for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                self.assertEqual(inv_e[cname]["status"], "matched", (cov, cname, inv_e[cname]))

        # 3) Tiny scale y ~ 1e-15 normal noisy IV: diagnostics and ols_scale must stay matched
        d_y = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng_edge.normal(scale=0.25, size=n)
        y_tiny = (1.5 + 2.0 * d_y - 0.6 * x1 + rng_edge.normal(scale=0.4, size=n)) * 1e-15
        df_ytiny = pd.DataFrame({"y": y_tiny, "d": d_y, "x1": x1, "z1": z1, "z2": z2})
        for cov in ("unadjusted", "robust"):
            spec_yt = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": cov}
            raw_yt = _doc({"rowsUsed": n, "covariance": cov, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
            vid_yt, dec_yt, sm_yt, pr_yt, _ = _meta_and_proof(df_ytiny, "iv_test", spec_yt, raw_yt, _sha(f"tiny_y_{cov}".encode()))
            rep_yt = verify_oracle(
                method="iv_test", frame=dec_yt, spec=spec_yt, result_raw=raw_yt,
                verification_id=vid_yt, source_meta=sm_yt, sample_proof=pr_yt,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
            for dname in ("weak_instrument", "endogeneity_wooldridge", "overid_sargan"):
                diag = next(d for d in rep_yt["diagnostics"] if d["name"] == dname)
                self.assertEqual(diag["status"], "matched", (cov, dname, diag))
                self.assertIsNotNone(diag["statistic"])
            inv_yt = {i["name"]: i for i in rep_yt["items"] if i["scope"] == "invariant"}
            for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                self.assertEqual(inv_yt[cname]["status"], "matched", (cov, cname, inv_yt[cname]))

        # 4) Small-noise non-masking: 1e-4 noise on N(500, 10^2) must NOT be masked
        spec_e = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
        x1_m = rng_edge.normal(500.0, 10.0, size=n)
        z1_m = rng_edge.normal(500.0, 10.0, size=n)
        z2_m = rng_edge.normal(500.0, 10.0, size=n)
        d_m = 0.7 * x1_m + 0.7 * z1_m - 0.3 * z2_m + 12.345 + rng_edge.normal(scale=1e-4, size=n)
        y_m = 1.3 * d_m + 0.7 * x1_m + 12.345 + rng_edge.normal(scale=1e-4, size=n)
        df_m = pd.DataFrame({"y": y_m, "d": d_m, "x1": x1_m, "z1": z1_m, "z2": z2_m})
        raw_m = _doc({"rowsUsed": n, "covariance": "robust", "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
        vid_m, dec_m, sm_m, pr_m, _ = _meta_and_proof(df_m, "iv_test", spec_e, raw_m, _sha(b"small_noise_non_mask"))
        rep_m = verify_oracle(
            method="iv_test", frame=dec_m, spec=spec_e, result_raw=raw_m,
            verification_id=vid_m, source_meta=sm_m, sample_proof=pr_m,
            checks=("row_permutation", "irrelevant_column", "ols_scale"),
        )
        for dname in ("weak_instrument", "endogeneity_wooldridge", "overid_sargan"):
            diag = next(d for d in rep_m["diagnostics"] if d["name"] == dname)
            self.assertEqual(diag["status"], "matched", (dname, diag))
            self.assertIsNotNone(diag["statistic"])

    def test_tier5_iv_2sls_mixed_tiny_large_shifted_scales_and_high_cond_qr(self):
        rng = np.random.default_rng(7)
        n = 40
        x1 = rng.normal(size=n)
        z1 = rng.normal(size=n)
        z2 = rng.normal(size=n)
        d = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
        y = 1.5 + 2.0 * d - 0.5 * x1 + rng.normal(scale=0.2, size=n)
        spec = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}

        # Baseline normal-scale execution (truth for mixed/tiny/large instrument & covariate rescaling)
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            df_base = pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": z2})
            csv_base = tmp_path / "base.csv"
            df_base.to_csv(csv_base, index=False)
            obs_base_2sls = _execute("iv_2sls", csv_base, {**spec, "instrumentJustification": "scale invariance"}, tmp_path / "b_2sls")
            raw_base_2sls = Path(obs_base_2sls["resultPath"]).read_bytes()
            obs_base_test = _execute("iv_test", csv_base, spec, tmp_path / "b_test")
            raw_base_test = Path(obs_base_test["resultPath"]).read_bytes()

            # 1) Mixed-scale instruments (z1 ~ 1.0, z2 ~ 1e-15), 2) Uniform tiny instruments (z1, z2 ~ 1e-15),
            # 3) Large covariate (x1 ~ 1e15, with x1 coef rescaled by 1e-15 in observed), 4) Shifted low-variance (N(500, 1e-5))
            rescaled_cases = [
                ("z_mix_1_1e-15", pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": z2 * 1e-15}), 1.0),
                ("z_tiny_1e-15", pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1 * 1e-15, "z2": z2 * 1e-15}), 1.0),
                ("x_big_1e15", pd.DataFrame({"y": y, "d": d, "x1": x1 * 1e15, "z1": z1, "z2": z2}), 1e15),
            ]
            for tag, df_case, x1_scale in rescaled_cases:
                res_2sls_obj = json.loads(raw_base_2sls)
                if x1_scale != 1.0:
                    for coef in res_2sls_obj["coefficients"]:
                        if coef["term"] == "x1":
                            coef["estimate"] /= x1_scale
                            coef["stdError"] /= x1_scale
                            coef["confLow"] /= x1_scale
                            coef["confHigh"] /= x1_scale
                raw_2sls_adj = _doc(res_2sls_obj)
                vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df_case, "iv_2sls", spec, raw_2sls_adj, _sha(f"{tag}_s".encode()))
                with warnings.catch_warnings(record=True) as caught_s:
                    warnings.simplefilter("always")
                    rep_s = verify_oracle(
                        method="iv_2sls", frame=dec_s, spec=spec, result_raw=raw_2sls_adj,
                        verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s,
                        checks=("row_permutation", "irrelevant_column", "ols_scale"),
                    )
                self.assertFalse(
                    any("ValueWarning" in str(w.category) or "SingularMatrixWarning" in str(w.category) for w in caught_s),
                    f"{tag} iv_2sls warnings: {[str(w.message) for w in caught_s]}",
                )
                for item in rep_s["items"]:
                    if item["scope"] in ("identity", "coefficient", "inference", "invariant"):
                        self.assertEqual(item["status"], "matched", (tag, item))
                for diag in rep_s["diagnostics"]:
                    self.assertEqual(diag["status"], "matched", (tag, diag))

                vid_t, dec_t, sm_t, pr_t, _ = _meta_and_proof(df_case, "iv_test", spec, raw_base_test, _sha(f"{tag}_t".encode()))
                with warnings.catch_warnings(record=True) as caught_t:
                    warnings.simplefilter("always")
                    rep_t = verify_oracle(
                        method="iv_test", frame=dec_t, spec=spec, result_raw=raw_base_test,
                        verification_id=vid_t, source_meta=sm_t, sample_proof=pr_t,
                        checks=("row_permutation", "irrelevant_column", "ols_scale"),
                    )
                self.assertFalse(
                    any("ValueWarning" in str(w.category) or "SingularMatrixWarning" in str(w.category) for w in caught_t),
                    f"{tag} iv_test warnings: {[str(w.message) for w in caught_t]}",
                )
                for item in rep_t["items"]:
                    self.assertEqual(item["status"], "matched", (tag, item))
                for diag in rep_t["diagnostics"]:
                    self.assertEqual(diag["status"], "matched", (tag, diag))

            # 4) Shifted low-variance N(500, 1e-5)
            x1_s = 500.0 + 1e-5 * x1
            z1_s = 500.0 + 1e-5 * z1
            z2_s = 500.0 + 1e-5 * z2
            d_s = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
            y_s = 1.5 + 2.0 * d_s - 0.5 * x1 + rng.normal(scale=0.2, size=n)
            df_shift = pd.DataFrame({"y": y_s, "d": d_s, "x1": x1_s, "z1": z1_s, "z2": z2_s})
            raw_shift_t = _doc({"rowsUsed": n, "covariance": "robust", "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
            vid_sh, dec_sh, sm_sh, pr_sh, _ = _meta_and_proof(df_shift, "iv_test", spec, raw_shift_t, _sha(b"shifted_500_1e-5"))
            rep_sh = verify_oracle(
                method="iv_test", frame=dec_sh, spec=spec, result_raw=raw_shift_t,
                verification_id=vid_sh, source_meta=sm_sh, sample_proof=pr_sh,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
            diags_sh = {d_i["name"]: d_i for d_i in rep_sh["diagnostics"]}
            self.assertEqual(diags_sh["iv_rank"]["status"], "matched", diags_sh["iv_rank"])
            for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                item_sh = next(i for i in rep_sh["items"] if i["name"] == cname)
                self.assertEqual(item_sh["status"], "matched", (cname, item_sh))

            # 5) High condition number in second stage (cond(x_hat_u) ~ 1e9, cond_z ~ 2.0 <= maxCondition)
            d_cond = x1 + 1e-9 * (0.6 * z1 + 0.5 * z2) + 1e-9 * rng.normal(scale=0.1, size=n)
            y_cond = 1.5 + 2.0 * d_cond - 0.5 * x1 + rng.normal(scale=0.2, size=n)
            df_cond = pd.DataFrame({"y": y_cond, "d": d_cond, "x1": x1, "z1": z1, "z2": z2})
            for cov_c in ("robust", "unadjusted"):
                spec_c = {**spec, "covariance": cov_c}
                raw_c = _doc({"rowsUsed": n, "covariance": cov_c, "coefficients": []})
                vid_c, dec_c, sm_c, pr_c, _ = _meta_and_proof(df_cond, "iv_2sls", spec_c, raw_c, _sha(f"cond1e9_{cov_c}".encode()))
                rep_c = verify_oracle(
                    method="iv_2sls", frame=dec_c, spec=spec_c, result_raw=raw_c,
                    verification_id=vid_c, source_meta=sm_c, sample_proof=pr_c,
                    checks=("row_permutation", "irrelevant_column"),
                )
                inv_c = {i["name"]: i for i in rep_c["items"] if i["scope"] == "invariant"}
                self.assertEqual(inv_c["row_permutation"]["status"], "matched", (cov_c, inv_c["row_permutation"]))
                self.assertEqual(inv_c["irrelevant_column"]["status"], "matched", (cov_c, inv_c["irrelevant_column"]))

    def test_tier5_did_static_and_rdd_sharp_tiny_scale_normalization(self):
        rng = np.random.default_rng(101)
        n = 80
        g = np.repeat([0, 1], n // 2)
        p = np.tile([0, 1], n // 2)
        x1 = rng.normal(size=n)
        y = 1.0 + 0.5 * g + 0.8 * p + 2.3 * (g * p) + 0.4 * x1 + rng.normal(scale=0.3, size=n)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            df_did_base = pd.DataFrame({"y": y, "g": g, "p": p, "x1": x1})
            csv_did = tmp_path / "did_base.csv"
            df_did_base.to_csv(csv_did, index=False)
            for cov in ("iid", "HC1"):
                spec_did = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": ["x1"], "covariance": cov}
                obs_did = _execute("did_static", csv_did, spec_did, tmp_path / f"did_{cov}")
                res_obj = json.loads(Path(obs_did["resultPath"]).read_bytes())
                for c_entry in res_obj["coefficients"]:
                    if c_entry["term"] == "x1":
                        c_entry["estimate"] *= 1e15
                        c_entry["stdError"] *= 1e15
                        c_entry["confLow"] *= 1e15
                        c_entry["confHigh"] *= 1e15
                raw_tiny_did = _doc(res_obj)
                df_did_tiny = pd.DataFrame({"y": y, "g": g, "p": p, "x1": x1 * 1e-15})
                vid_d, dec_d, sm_d, pr_d, _ = _meta_and_proof(df_did_tiny, "did_static", spec_did, raw_tiny_did, _sha(f"did_tiny_{cov}".encode()))
                with warnings.catch_warnings(record=True) as caught_d:
                    warnings.simplefilter("always")
                    rep_d = verify_oracle(
                        method="did_static", frame=dec_d, spec=spec_did, result_raw=raw_tiny_did,
                        verification_id=vid_d, source_meta=sm_d, sample_proof=pr_d,
                        checks=("row_permutation", "irrelevant_column"),
                    )
                self.assertFalse(
                    any("rank-deficient" in str(w.message).lower() for w in caught_d),
                    f"did_static/{cov} warnings: {[str(w.message) for w in caught_d]}",
                )
                for item in rep_d["items"]:
                    self.assertEqual(item["status"], "matched", (cov, item))

            # rdd_sharp with runningVar and bandwidth h scaled by 1e-16
            df_rdd_base = pd.read_csv(FIXTURES / "rdrobust_senate.csv").dropna(subset=["vote", "margin"]).reset_index(drop=True)
            csv_rdd = tmp_path / "rdd_base.csv"
            df_rdd_base.to_csv(csv_rdd, index=False)
            spec_rdd = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0, "covariates": []}
            obs_rdd = _execute("rdd_sharp", csv_rdd, spec_rdd, tmp_path / "rdd_base")
            rdd_obj = json.loads(Path(obs_rdd["resultPath"]).read_bytes())
            rdd_obj["bandwidth"]["h"] *= 1e-16
            raw_rdd_tiny = _doc(rdd_obj)
            df_rdd_tiny = df_rdd_base.copy()
            df_rdd_tiny["margin"] = df_rdd_tiny["margin"] * 1e-16
            vid_r, dec_r, sm_r, pr_r, _ = _meta_and_proof(df_rdd_tiny, "rdd_sharp", spec_rdd, raw_rdd_tiny, _sha(b"rdd_tiny_1e-16"))
            with warnings.catch_warnings(record=True) as caught_r:
                warnings.simplefilter("always")
                rep_r = verify_oracle(
                    method="rdd_sharp", frame=dec_r, spec=spec_rdd, result_raw=raw_rdd_tiny,
                    verification_id=vid_r, source_meta=sm_r, sample_proof=pr_r,
                    checks=("row_permutation",),
                )
            self.assertFalse(
                any("rank-deficient" in str(w.message).lower() for w in caught_r),
                f"rdd_sharp warnings: {[str(w.message) for w in caught_r]}",
            )
            items_r = {i["name"]: i for i in rep_r["items"]}
            self.assertEqual(items_r["coefficient:conventional"]["status"], "matched", items_r["coefficient:conventional"])
            self.assertEqual(items_r["row_permutation"]["status"], "matched", items_r["row_permutation"])

    def test_tier5_iv_collinear_excluded_instr_cond_xhat_and_solve_triangular_fallback(self):
        from scipy import linalg as la
        from unittest.mock import patch

        from killstata_econometrics_engine.verification_oracles import _fit_iv_2sls

        # 1) Excluded instrument nearly collinear with covariate/instrument/constant:
        #    z2 = x1 + 1e-10*noise, z2 = z1 + 1e-10*noise, z2 = 500 + 1e-5*noise
        rng = np.random.default_rng(7)
        n = 40
        x1 = rng.normal(size=n)
        z1 = rng.normal(size=n)
        noise_z2 = rng.normal(size=n)
        d = 0.6 * z1 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
        y = 1.5 + 2.0 * d - 0.5 * x1 + rng.normal(scale=0.2, size=n)
        spec = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"]}

        for cov_c in ("robust", "unadjusted"):
            df_exact = pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": noise_z2})
            raw_exact = _doc({"rowsUsed": n, "covariance": cov_c, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
            vid_e, dec_e, sm_e, pr_e, _ = _meta_and_proof(df_exact, "iv_test", {**spec, "covariance": cov_c}, raw_exact, _sha(f"exact_{cov_c}".encode()))
            rep_exact = verify_oracle(
                method="iv_test", frame=dec_e, spec={**spec, "covariance": cov_c}, result_raw=raw_exact,
                verification_id=vid_e, source_meta=sm_e, sample_proof=pr_e, checks=(),
            )
            fs_exact = next(d_i["statistic"] for d_i in rep_exact["diagnostics"] if d_i["name"] == "weak_instrument")

            collinear_cases = [
                ("z2_eq_x1_plus_1e-10", x1 + 1e-10 * noise_z2),
                ("z2_eq_z1_plus_1e-10", z1 + 1e-10 * noise_z2),
                ("z2_eq_500_plus_1e-5", 500.0 + 1e-5 * noise_z2),
            ]
            for tag, z2_col in collinear_cases:
                df_c = pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": z2_col})
                for method_c in ("iv_test", "iv_2sls"):
                    raw_c = _doc(
                        {"rowsUsed": n, "covariance": cov_c, "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}}
                        if method_c == "iv_test"
                        else {"rowsUsed": n, "covariance": cov_c, "coefficients": []}
                    )
                    vid_c, dec_c, sm_c, pr_c, _ = _meta_and_proof(df_c, method_c, {**spec, "covariance": cov_c}, raw_c, _sha(f"{tag}_{method_c}_{cov_c}".encode()))
                    with warnings.catch_warnings(record=True) as caught:
                        warnings.simplefilter("always")
                        rep_c = verify_oracle(
                            method=method_c, frame=dec_c, spec={**spec, "covariance": cov_c}, result_raw=raw_c,
                            verification_id=vid_c, source_meta=sm_c, sample_proof=pr_c,
                            checks=("row_permutation", "irrelevant_column", "ols_scale"),
                        )
                    self.assertFalse(
                        any("ValueWarning" in str(w.category) or "SingularMatrixWarning" in str(w.category) for w in caught),
                        f"{tag}/{method_c}/{cov_c} warnings: {[str(w.message) for w in caught]}",
                    )
                    weak_d = next(d_i for d_i in rep_c["diagnostics"] if d_i["name"] == "weak_instrument")
                    self.assertEqual(weak_d["status"], "matched", (tag, method_c, cov_c, weak_d))
                    self.assertTrue(
                        abs(weak_d["statistic"] - fs_exact) <= 1e-7 + 1e-5 * abs(fs_exact),
                        (tag, method_c, cov_c, weak_d["statistic"], fs_exact),
                    )
                    inv = {i["name"]: i for i in rep_c["items"] if i["scope"] == "invariant"}
                    for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                        self.assertEqual(inv[cname]["status"], "matched", (tag, method_c, cov_c, cname, inv[cname]))

        # 2) xhat_cond_1e9 (fresh seed7 + seed11): row_permutation MUST match for both robust & unadjusted
        for seed in (7, 11):
            rng_s = np.random.default_rng(seed)
            x1_s = rng_s.normal(size=n)
            z1_s = rng_s.normal(size=n)
            z2_s = rng_s.normal(size=n)
            d_s = x1_s + 1e-9 * (0.6 * z1_s + 0.5 * z2_s) + 1e-9 * rng_s.normal(scale=0.1, size=n)
            y_s = 1.5 + 2.0 * d_s - 0.5 * x1_s + rng_s.normal(scale=0.2, size=n)
            df_s = pd.DataFrame({"y": y_s, "d": d_s, "x1": x1_s, "z1": z1_s, "z2": z2_s})
            for cov_s in ("robust", "unadjusted"):
                spec_s = {**spec, "covariance": cov_s}
                raw_s = _doc({"rowsUsed": n, "covariance": cov_s, "coefficients": []})
                vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df_s, "iv_2sls", spec_s, raw_s, _sha(f"xhat1e9_s{seed}_{cov_s}".encode()))
                rep_s = verify_oracle(
                    method="iv_2sls", frame=dec_s, spec=spec_s, result_raw=raw_s,
                    verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s,
                    checks=("row_permutation",),
                )
                diags_s = {d_i["name"]: d_i for d_i in rep_s["diagnostics"]}
                self.assertEqual(diags_s["iv_rank"]["status"], "matched", (seed, cov_s, diags_s["iv_rank"]))
                inv_s = next(i for i in rep_s["items"] if i["name"] == "row_permutation")
                self.assertEqual(inv_s["status"], "matched", (seed, cov_s, inv_s))

        # 3) xhat_weak_1e-12 (d = x1 + 1e-12 * z1): ill_conditioned with condition > 1e12
        df_weak = pd.DataFrame({"y": y, "d": x1 + 1e-12 * z1, "x1": x1, "z1": z1, "z2": noise_z2})
        raw_weak = _doc({"rowsUsed": n, "covariance": "robust", "coefficients": []})
        vid_w, dec_w, sm_w, pr_w, _ = _meta_and_proof(df_weak, "iv_2sls", {**spec, "covariance": "robust"}, raw_weak, _sha(b"xhat_weak_1e-12"))
        rep_weak = verify_oracle(
            method="iv_2sls", frame=dec_w, spec={**spec, "covariance": "robust"}, result_raw=raw_weak,
            verification_id=vid_w, source_meta=sm_w, sample_proof=pr_w,
            checks=("row_permutation",),
        )
        iv_rank_w = next(d_i for d_i in rep_weak["diagnostics"] if d_i["name"] == "iv_rank")
        self.assertEqual(iv_rank_w["status"], "unknown", iv_rank_w)
        self.assertEqual(iv_rank_w["reason"], "ill_conditioned", iv_rank_w)
        self.assertGreater(iv_rank_w["details"]["condition"], 1e12, iv_rank_w)
        inv_w = next(i for i in rep_weak["items"] if i["name"] == "row_permutation")
        self.assertEqual(inv_w["status"], "not_applicable", inv_w)
        self.assertEqual(inv_w["reason"], "ill_conditioned", inv_w)

        # 4) Exact collinearity z2 = x1 -> rank_deficient
        df_rank = pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": x1.copy()})
        raw_rank = _doc({"rowsUsed": n, "covariance": "robust", "coefficients": []})
        vid_rk, dec_rk, sm_rk, pr_rk, _ = _meta_and_proof(df_rank, "iv_2sls", {**spec, "covariance": "robust"}, raw_rank, _sha(b"z2_eq_x1_exact"))
        rep_rank = verify_oracle(
            method="iv_2sls", frame=dec_rk, spec={**spec, "covariance": "robust"}, result_raw=raw_rank,
            verification_id=vid_rk, source_meta=sm_rk, sample_proof=pr_rk,
            checks=("row_permutation",),
        )
        iv_rank_rk = next(d_i for d_i in rep_rank["diagnostics"] if d_i["name"] == "iv_rank")
        self.assertEqual(iv_rank_rk["status"], "different", iv_rank_rk)
        self.assertEqual(iv_rank_rk["reason"], "rank_deficient", iv_rank_rk)

        # 5) Monkey-patched la.solve_triangular raising LinAlgError -> clean fallback, no uncaught LinAlgError
        df_ok = pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": noise_z2})
        pol = {"atol": 1e-7, "rtol": 1e-5, "maxCondition": 1e12}
        for cov_f in ("robust", "unadjusted"):
            expected_fit = _fit_iv_2sls(df_ok, "y", "d", ["x1"], ["z1", "z2"], cov_f, pol)
            with patch.object(la, "solve_triangular", side_effect=la.LinAlgError("forced triangular fail")):
                fallback_fit = _fit_iv_2sls(df_ok, "y", "d", ["x1"], ["z1", "z2"], cov_f, pol)
            self.assertTrue(fallback_fit["stable"])
            self.assertTrue(np.allclose(fallback_fit["beta"], expected_fit["beta"], rtol=1e-10, atol=1e-12))
            self.assertTrue(np.allclose(fallback_fit["cov"], expected_fit["cov"], rtol=1e-10, atol=1e-12))

    def test_tier5_iv_disjoint_subgroup_singular_hc0_and_free_ols_ill_conditioned(self):
        import pyfixest as pf
        from scipy import linalg as la
        import statsmodels.api as sm

        from killstata_econometrics_engine.verification_oracles import _fit_free_ols

        # 1) Disjoint-support subgroup IV: x1=[1,1,1,1,0,0,0,0], z1/z2 active only in x1=1 where d = 2*z1 + 3*z2 is exact.
        df_sub = pd.DataFrame({
            "x1": [1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0],
            "z1": [1.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            "z2": [0.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            "d": [2.0, 3.0, 5.0, 0.0, 1.0, -1.0, 2.0, -2.0],
            "y": [4.1, 6.2, 9.8, 0.2, 1.5, -1.4, 3.1, -2.9],
        })
        spec_sub = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
        for m_sub in ("iv_test", "iv_2sls"):
            raw_sub = _doc(
                {"rowsUsed": 8, "covariance": "robust", "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}}
                if m_sub == "iv_test"
                else {"rowsUsed": 8, "covariance": "robust", "coefficients": []}
            )
            vid_sub, dec_sub, sm_sub, pr_sub, _ = _meta_and_proof(df_sub, m_sub, spec_sub, raw_sub, _sha(f"sub_{m_sub}".encode()))
            rep_sub = verify_oracle(
                method=m_sub, frame=dec_sub, spec=spec_sub, result_raw=raw_sub,
                verification_id=vid_sub, source_meta=sm_sub, sample_proof=pr_sub, checks=(),
            )
            weak_sub = next(d_i for d_i in rep_sub["diagnostics"] if d_i["name"] == "weak_instrument")
            self.assertEqual(weak_sub["status"], "unknown", (m_sub, weak_sub))
            self.assertEqual(weak_sub["reason"], "statistic_unavailable", (m_sub, weak_sub))
            self.assertIsNone(weak_sub["statistic"], (m_sub, weak_sub))
            self.assertIsNone(weak_sub["p"], (m_sub, weak_sub))

        # 2) free_ols ill-conditioned design (eps = 1e-6..1e-9): statsmodels HC0..HC3, pyfixest HC1/CRV1, row_permutation & positive PSD cov
        rng = np.random.default_rng(7)
        n = 40
        x1 = rng.normal(size=n)
        z1 = rng.normal(size=n)
        y = 1.5 + 2.0 * x1 + rng.normal(scale=0.3, size=n)
        cl = np.repeat(np.arange(8), 5)
        ident = make_read_identity("a" * 64, {"format": "csv"}, range(1, n + 1))

        cache = ENGINE.parent / ".cache"
        cache.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            tmp_path = Path(tmp)
            # 2a) cond ~ 2.16e6 (eps = 1e-6): statsmodels nonrobust/HC0/HC1 must match all items & invariants;
            #     at eps = 1e-4 (cond ~ 2.16e4), HC2/HC3 also match statsmodels; at eps = 1e-6 HC2/HC3 pass row_permutation & irrelevant_column.
            df_e6 = pd.DataFrame({
                "y": y, "x1": x1, "x2": x1 + 1e-6 * z1, "cl": cl,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            spec_free = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": []}
            for cov_sm in ("nonrobust", "HC0", "HC1"):
                fit_sm = fit_statsmodels_ols("y ~ x1 + x2", df_e6, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": cov_sm})
                rec_sm = save_result(fit_sm, tmp_path / f"sm_{cov_sm}.json", data=df_e6, csv_table=False)
                raw_sm = _doc(rec_sm)
                vid_f, dec_f, sm_f, pr_f, _ = _meta_and_proof(df_e6, "free_ols", spec_free, raw_sm, _sha(f"free_sm_{cov_sm}".encode()))
                rep_f = verify_oracle(
                    method="free_ols", frame=dec_f, spec=spec_free, result_raw=raw_sm,
                    verification_id=vid_f, source_meta=sm_f, sample_proof=pr_f,
                    checks=("row_permutation", "irrelevant_column"),
                )
                for item in rep_f["items"]:
                    self.assertEqual(item["status"], "matched", (cov_sm, item))

            df_e4 = pd.DataFrame({
                "y": y, "x1": x1, "x2": x1 + 1e-4 * z1, "cl": cl,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            for cov_sm in ("HC2", "HC3"):
                fit_sm4 = fit_statsmodels_ols("y ~ x1 + x2", df_e4, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": cov_sm})
                rec_sm4 = save_result(fit_sm4, tmp_path / f"sm4_{cov_sm}.json", data=df_e4, csv_table=False)
                raw_sm4 = _doc(rec_sm4)
                vid_f4, dec_f4, sm_f4, pr_f4, _ = _meta_and_proof(df_e4, "free_ols", spec_free, raw_sm4, _sha(f"free_sm4_{cov_sm}".encode()))
                rep_f4 = verify_oracle(
                    method="free_ols", frame=dec_f4, spec=spec_free, result_raw=raw_sm4,
                    verification_id=vid_f4, source_meta=sm_f4, sample_proof=pr_f4,
                    checks=("row_permutation", "irrelevant_column"),
                )
                for item in rep_f4["items"]:
                    self.assertEqual(item["status"], "matched", (cov_sm, item))

                fit_sm6 = fit_statsmodels_ols("y ~ x1 + x2", df_e6, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": cov_sm})
                rec_sm6 = save_result(fit_sm6, tmp_path / f"sm6_{cov_sm}.json", data=df_e6, csv_table=False)
                raw_sm6 = _doc(rec_sm6)
                vid_f6, dec_f6, sm_f6, pr_f6, _ = _meta_and_proof(df_e6, "free_ols", spec_free, raw_sm6, _sha(f"free_sm6_{cov_sm}".encode()))
                rep_f6 = verify_oracle(
                    method="free_ols", frame=dec_f6, spec=spec_free, result_raw=raw_sm6,
                    verification_id=vid_f6, source_meta=sm_f6, sample_proof=pr_f6,
                    checks=("row_permutation", "irrelevant_column"),
                )
                inv_f6 = {i["name"]: i for i in rep_f6["items"] if i["scope"] in ("coefficient", "invariant")}
                for k_name, k_item in inv_f6.items():
                    self.assertEqual(k_item["status"], "matched", (cov_sm, k_name, k_item))

            # 2b) pyfixest HC1 and CRV1 (0-FE at eps=1e-3 + 1-FE shifted_500_1e-4 + 2-FE CRV1): all items & row_permutation matched
            unit = np.repeat(np.arange(8), 5)
            year = np.tile(np.arange(5), 8)
            df_e3 = pd.DataFrame({
                "y": y, "x1": x1, "x2": x1 + 1e-3 * z1, "cl": cl,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            for tag_pf, df_pf, fe_pf, fml_base in (
                ("e3", df_e3, [], "y ~ x1 + x2"),
                ("fe_shift", pd.DataFrame({
                    "y": y, "x1": 500.0 + 1e-4 * x1, "x2": 500.0 + 1e-4 * z1,
                    "unit": unit, "year": year, "cl": cl, "row_id": pd.Series(ident["row_ids"], dtype="string"),
                }), ["unit"], "y ~ x1 + x2 | unit"),
                ("fe2_shift", pd.DataFrame({
                    "y": y, "x1": 500.0 + 1e-4 * x1, "x2": 500.0 + 1e-4 * z1,
                    "unit": unit, "year": year, "cl": cl, "row_id": pd.Series(ident["row_ids"], dtype="string"),
                }), ["unit", "year"], "y ~ x1 + x2 | unit + year"),
            ):
                for cl_cols, vcov_arg in (([], "HC1"), (["cl"], {"CRV1": "cl"})):
                    fit_pf = pf.feols(fml_base, data=df_pf, vcov=vcov_arg)
                    out_pf = tmp_path / f"pf_{tag_pf}_{len(cl_cols)}.json"
                    save_result(fit_pf, out_pf, data=df_pf, csv_table=False)
                    raw_pf = out_pf.read_bytes()
                    spec_pf = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": fe_pf, "clusterBy": cl_cols}
                    vid_p, dec_p, sm_p, pr_p, _ = _meta_and_proof(df_pf, "free_ols", spec_pf, raw_pf, _sha(f"free_pf_{tag_pf}_{len(cl_cols)}".encode()))
                    rep_p = verify_oracle(
                        method="free_ols", frame=dec_p, spec=spec_pf,
                        result_raw=raw_pf, verification_id=vid_p, source_meta=sm_p, sample_proof=pr_p,
                        checks=("row_permutation",),
                    )
                    for item in rep_p["items"]:
                        self.assertEqual(item["status"], "matched", (tag_pf, vcov_arg, item))

            # 2c) cond ~ 2.16e5..2.16e9 (eps = 1e-5..1e-9): finite positive symmetric PSD cov and exact row_permutation parity
            pol_free = {"atol": 1e-10, "rtol": 1e-8, "maxCondition": 1e12, "fwlTol": 1e-12}
            for eps_hi in (1e-5, 1e-6, 1e-7, 1e-8, 1e-9):
                df_hi = pd.DataFrame({
                    "y": y, "x1": x1, "x2": x1 + eps_hi * z1, "cl": cl,
                    "row_id": pd.Series(ident["row_ids"], dtype="string"),
                })
                fit_hi_base = fit_statsmodels_ols("y ~ x1 + x2", df_hi, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC1", "use_t": True})
                rec_hi_tmpl = save_result(fit_hi_base, tmp_path / f"hi_{eps_hi}.json", data=df_hi, csv_table=False)
                for cov_hi, cl_hi in (("HC0", []), ("HC1", []), ("HC2", []), ("HC3", []), ("CRV1", ["cl"])):
                    rec_hi = json.loads(json.dumps(rec_hi_tmpl))
                    if cl_hi:
                        rec_hi["library"] = "pyfixest"
                        rec_hi["model_class"] = "Feols"
                        rec_hi["clusters"] = {"variables": cl_hi, "counts": {"cl": 8}, "note": None}
                        rec_hi["coefficients"]["names"] = ["Intercept", '"x1"', '"x2"']
                        rec_hi["vcov"]["names"] = ["Intercept", '"x1"', '"x2"']
                        rec_hi["inference"]["df"] = 7.0
                        rec_hi["inference"]["library_config"] = {"method": "feols", "is_iv": False, "vcov_detail": "CRV1", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}}
                    else:
                        rec_hi["inference"]["library_config"] = {"cov_type": cov_hi, "use_t": True}
                    coef_names_hi = rec_hi["coefficients"]["names"]
                    base_hi = _fit_free_ols(df_hi, "y", ["x1", "x2"], coef_names_hi, True, [], cl_hi, rec_hi, pol_free)
                    self.assertTrue(base_hi["stable"], (eps_hi, cov_hi, base_hi))
                    self.assertTrue(base_hi["cov_ok"], (eps_hi, cov_hi))
                    self.assertTrue(np.isfinite(base_hi["cov"]).all(), (eps_hi, cov_hi))
                    self.assertTrue(np.allclose(base_hi["cov"], base_hi["cov"].T, rtol=1e-12, atol=1e-12), (eps_hi, cov_hi))
                    self.assertTrue(np.all(np.diagonal(base_hi["cov"]) > 0.0), (eps_hi, cov_hi, np.diagonal(base_hi["cov"])))
                    self.assertTrue(np.isfinite(base_hi["se"]).all(), (eps_hi, cov_hi, base_hi["se"]))

                    raw_hi = _doc(rec_hi)
                    spec_hi = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": cl_hi}
                    vid_h, dec_h, sm_h, pr_h, _ = _meta_and_proof(df_hi, "free_ols", spec_hi, raw_hi, _sha(f"hi_{eps_hi}_{cov_hi}".encode()))
                    rep_h = verify_oracle(
                        method="free_ols", frame=dec_h, spec=spec_hi, result_raw=raw_hi,
                        verification_id=vid_h, source_meta=sm_h, sample_proof=pr_h,
                        checks=("row_permutation",),
                    )
                    inv_h = next(i for i in rep_h["items"] if i["name"] == "row_permutation")
                    self.assertEqual(inv_h["status"], "matched", (eps_hi, cov_hi, inv_h))

            # 2d) shifted_500_1e-3 (full statsmodels parity) & shifted_500_1e-4 (invariants + positive PSD cov) & extreme y_tiny / x_tiny scaling
            df_shift3 = pd.DataFrame({
                "y": y, "x1": 500.0 + 1e-3 * x1, "x2": 500.0 + 1e-3 * z1,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            fit_sh3 = fit_statsmodels_ols("y ~ x1 + x2", df_shift3, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC1", "use_t": True})
            rec_sh3 = save_result(fit_sh3, tmp_path / "sh3.json", data=df_shift3, csv_table=False)
            raw_sh3 = _doc(rec_sh3)
            vid_sh3, dec_sh3, sm_sh3, pr_sh3, _ = _meta_and_proof(df_shift3, "free_ols", spec_free, raw_sh3, _sha(b"sh3"))
            rep_sh3 = verify_oracle(
                method="free_ols", frame=dec_sh3, spec=spec_free, result_raw=raw_sh3,
                verification_id=vid_sh3, source_meta=sm_sh3, sample_proof=pr_sh3,
                checks=("row_permutation", "ols_scale"),
            )
            for item in rep_sh3["items"]:
                self.assertEqual(item["status"], "matched", ("shifted_500_1e-3", item))

            df_shift0 = pd.DataFrame({
                "y": y, "x1": 500.0 + 1e-4 * x1, "x2": 500.0 + 1e-4 * z1,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            fit_sh0 = fit_statsmodels_ols("y ~ x1 + x2", df_shift0, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC1", "use_t": True})
            rec_sh0 = save_result(fit_sh0, tmp_path / "sh0.json", data=df_shift0, csv_table=False)
            raw_sh0 = _doc(rec_sh0)
            vid_sh0, dec_sh0, sm_sh0, pr_sh0, _ = _meta_and_proof(df_shift0, "free_ols", spec_free, raw_sh0, _sha(b"sh0"))
            rep_sh0 = verify_oracle(
                method="free_ols", frame=dec_sh0, spec=spec_free, result_raw=raw_sh0,
                verification_id=vid_sh0, source_meta=sm_sh0, sample_proof=pr_sh0,
                checks=("row_permutation", "ols_scale"),
            )
            for inv_name in ("row_permutation", "ols_scale"):
                inv_sh0 = next(i for i in rep_sh0["items"] if i["name"] == inv_name)
                self.assertEqual(inv_sh0["status"], "matched", ("shifted_500_1e-4", inv_sh0))

            df_tiny10 = pd.DataFrame({
                "y": y * 1e-10, "x1": x1 * 1e-10, "x2": z1 * 1e-10,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            fit_tiny10 = fit_statsmodels_ols("y ~ x1 + x2", df_tiny10, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC1", "use_t": True})
            rec_tiny10 = save_result(fit_tiny10, tmp_path / "tiny10.json", data=df_tiny10, csv_table=False)
            raw_tiny10 = _doc(rec_tiny10)
            vid_ty10, dec_ty10, sm_ty10, pr_ty10, _ = _meta_and_proof(df_tiny10, "free_ols", spec_free, raw_tiny10, _sha(b"tiny10"))
            rep_ty10 = verify_oracle(
                method="free_ols", frame=dec_ty10, spec=spec_free, result_raw=raw_tiny10,
                verification_id=vid_ty10, source_meta=sm_ty10, sample_proof=pr_ty10,
                checks=("row_permutation", "ols_scale"),
            )
            for item in rep_ty10["items"]:
                self.assertEqual(item["status"], "matched", ("y_tiny_1e-10", item))

            df_tiny15 = pd.DataFrame({
                "y": y * 1e-15, "x1": x1 * 1e-15, "x2": z1 * 1e-15,
                "row_id": pd.Series(ident["row_ids"], dtype="string"),
            })
            fit_unscaled = sm.OLS(y, sm.add_constant(np.column_stack([x1, z1]))).fit(cov_type="HC1", use_t=True)
            rec_tiny15 = json.loads(json.dumps(rec_tiny10))
            rec_tiny15["coefficients"]["estimate"] = [float(fit_unscaled.params[0]) * 1e-15, float(fit_unscaled.params[1]), float(fit_unscaled.params[2])]
            rec_tiny15["coefficients"]["std_error"] = [float(fit_unscaled.bse[0]) * 1e-15, float(fit_unscaled.bse[1]), float(fit_unscaled.bse[2])]
            rec_tiny15["coefficients"]["t"] = np.asarray(fit_unscaled.tvalues, dtype=float).tolist()
            rec_tiny15["coefficients"]["p"] = np.asarray(fit_unscaled.pvalues, dtype=float).tolist()
            rec_tiny15["coefficients"]["ci_low"] = [float(fit_unscaled.conf_int()[0, 0]) * 1e-15, float(fit_unscaled.conf_int()[1, 0]), float(fit_unscaled.conf_int()[2, 0])]
            rec_tiny15["coefficients"]["ci_high"] = [float(fit_unscaled.conf_int()[0, 1]) * 1e-15, float(fit_unscaled.conf_int()[1, 1]), float(fit_unscaled.conf_int()[2, 1])]
            raw_tiny15 = _doc(rec_tiny15)
            vid_ty15, dec_ty15, sm_ty15, pr_ty15, _ = _meta_and_proof(df_tiny15, "free_ols", spec_free, raw_tiny15, _sha(b"tiny15"))
            rep_ty15 = verify_oracle(
                method="free_ols", frame=dec_ty15, spec=spec_free, result_raw=raw_tiny15,
                verification_id=vid_ty15, source_meta=sm_ty15, sample_proof=pr_ty15,
                checks=("row_permutation", "ols_scale"),
            )
            for item in rep_ty15["items"]:
                self.assertEqual(item["status"], "matched", ("y_tiny_1e-15", item))

            # 2e) _fit_free_ols fallback when la.solve_triangular raises LinAlgError
            fit_e6 = fit_statsmodels_ols("y ~ x1 + x2", df_e6, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC1"})
            rec_e6 = save_result(fit_e6, tmp_path / "sm_fallback.json", data=df_e6, csv_table=False)
            exp_fit = _fit_free_ols(df_e6, "y", ["x1", "x2"], rec_e6["coefficients"]["names"], True, [], [], rec_e6, pol_free)
            with patch.object(la, "solve_triangular", side_effect=la.LinAlgError("forced triangular fail")):
                fb_fit = _fit_free_ols(df_e6, "y", ["x1", "x2"], rec_e6["coefficients"]["names"], True, [], [], rec_e6, pol_free)
            self.assertTrue(fb_fit["stable"])
            self.assertTrue(np.allclose(fb_fit["beta"], exp_fit["beta"], rtol=1e-8, atol=1e-10))
            self.assertTrue(np.allclose(fb_fit["cov"], exp_fit["cov"], rtol=1e-8, atol=1e-10))

    def test_tier5_iv_partially_disjoint_multi_instrument_hc0_rank_gate(self):
        # Gap 1: Partially disjoint multi-instrument support (q=2: exact fit on x1=1 subgroup, nonzero v_hat on x1=0)
        for tag, d_vals in (
            ("pdis2_norm", [0.0, 3.0, 3.0, 0.0, 1.2, -0.8, 1.9, -2.1]),
            ("pdis2_3000", [0.0, 3000.0, 3000.0, 0.0, 1.2, -0.8, 1.9, -2.1]),
        ):
            df_pdis2 = pd.DataFrame({
                "x1": [1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0],
                "z1": [0.0, 0.0, 0.0, 0.0, 1.0, -1.0, 2.0, -2.0],
                "z2": [0.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                "d": d_vals,
                "y": [0.1, 6.2, 5.8, -0.1, 2.5, -1.4, 4.1, -3.9],
            })
            spec = {
                "dependentVar": "y",
                "treatmentVar": "d",
                "covariates": ["x1"],
                "instrumentVars": ["z1", "z2"],
                "covariance": "robust",
            }
            for method_name in ("iv_test", "iv_2sls"):
                raw = _doc(
                    {"rowsUsed": 8, "covariance": "robust", "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}}
                    if method_name == "iv_test"
                    else {"rowsUsed": 8, "covariance": "robust", "coefficients": []}
                )
                vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_pdis2, method_name, spec, raw, _sha(f"{tag}_{method_name}".encode()))
                rep = verify_oracle(
                    method=method_name,
                    frame=dec,
                    spec=spec,
                    result_raw=raw,
                    verification_id=vid,
                    source_meta=sm_m,
                    sample_proof=pr_m,
                    checks=("row_permutation", "irrelevant_column", "ols_scale"),
                )
                weak = next(d_i for d_i in rep["diagnostics"] if d_i["name"] == "weak_instrument")
                self.assertEqual(weak["status"], "unknown", (tag, method_name, weak))
                self.assertEqual(weak["reason"], "statistic_unavailable", (tag, method_name, weak))
                self.assertIsNone(weak["statistic"], (tag, method_name, weak))
                self.assertIsNone(weak["p"], (tag, method_name, weak))
                items = {i["name"]: i for i in rep["items"]}
                for fname in ("first_stage_stat", "first_stage_p", "first_stage_dist"):
                    self.assertEqual(items[fname]["status"], "unknown", (tag, method_name, fname, items[fname]))
                    self.assertEqual(items[fname]["reason"], "statistic_unavailable", (tag, method_name, fname, items[fname]))
                for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                    self.assertEqual(items[cname]["status"], "matched", (tag, method_name, cname, items[cname]))

        # Non-masking: 1e-14 tiny-scale & 500 + 1e-4*z shifted non-singular IV must remain matched
        rng = np.random.default_rng(123)
        n_ok = 24
        x1_ok = rng.normal(size=n_ok)
        z1_ok = rng.normal(size=n_ok)
        z2_ok = rng.normal(size=n_ok)
        d_tiny = (0.6 * z1_ok + 0.5 * z2_ok + 0.3 * x1_ok) * 1e-14 + rng.normal(scale=0.15e-14, size=n_ok)
        y_tiny = 1.5 + 2.0e14 * d_tiny + 0.4 * x1_ok + rng.normal(scale=0.3, size=n_ok)
        d_shift = 500.0 + 1e-4 * (0.6 * z1_ok + 0.5 * z2_ok + 0.3 * x1_ok) + rng.normal(scale=0.15e-4, size=n_ok)
        y_shift = 1.5 + 2.0 * d_shift + 0.4 * x1_ok + rng.normal(scale=0.3, size=n_ok)
        for tag_ok, d_col, y_col, z1_c, z2_c in (
            ("non_mask_1e-14", d_tiny, y_tiny, z1_ok, z2_ok),
            ("non_mask_500_1e-4", d_shift, y_shift, 500.0 + 1e-4 * z1_ok, 500.0 + 1e-4 * z2_ok),
        ):
            df_ok = pd.DataFrame({"y": y_col, "d": d_col, "x1": x1_ok, "z1": z1_c, "z2": z2_c})
            spec_ok = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
            raw_ok = _doc({"rowsUsed": n_ok, "covariance": "robust", "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
            vid_ok, dec_ok, sm_ok, pr_ok, _ = _meta_and_proof(df_ok, "iv_test", spec_ok, raw_ok, _sha(tag_ok.encode()))
            rep_ok = verify_oracle(
                method="iv_test", frame=dec_ok, spec=spec_ok, result_raw=raw_ok,
                verification_id=vid_ok, source_meta=sm_ok, sample_proof=pr_ok,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
            weak_ok = next(d_i for d_i in rep_ok["diagnostics"] if d_i["name"] == "weak_instrument")
            self.assertEqual(weak_ok["status"], "matched", (tag_ok, weak_ok))
            self.assertIsNotNone(weak_ok["statistic"], (tag_ok, weak_ok))
            inv_ok = {i["name"]: i for i in rep_ok["items"] if i["scope"] == "invariant"}
            for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                self.assertEqual(inv_ok[cname]["status"], "matched", (tag_ok, cname, inv_ok[cname]))

    def test_tier5_free_ols_and_iv_extreme_tiny_scale_1e_160_no_overflow(self):
        from killstata_econometrics_engine.verification_oracles import _ORACLE_POLICIES, _fit_free_ols

        # Gap 2: 1e-160 scale OLS (statsmodels nonrobust + pyfixest iid) + IV unadjusted + HC2 leverage clamp
        rng = np.random.default_rng(123)
        n = 40
        x1_0 = rng.normal(size=n)
        x2_0 = rng.normal(size=n)
        y_0 = 1.0 + 2.0 * x1_0 - 0.5 * x2_0 + rng.normal(scale=0.3, size=n)

        scale = 1e-160
        ident = make_read_identity("b" * 64, {"format": "csv"}, range(1, n + 1))
        df_0 = pd.DataFrame({"y": y_0, "x1": x1_0, "x2": x2_0, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        df_tiny = pd.DataFrame({"y": y_0 * scale, "x1": x1_0 * scale, "x2": x2_0 * scale, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        spec_free = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": []}

        fit_ref = fit_statsmodels_ols("y ~ x1 + x2", df_0, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "nonrobust", "use_t": True})
        with tempfile.TemporaryDirectory() as tmp:
            rec_tmpl = save_result(fit_ref, Path(tmp) / "ref.json", data=df_0, csv_table=False)

        for tag, lib, model_class, coef_names, lib_cfg in (
            ("sm_nonrobust", "statsmodels", "OLS", ["Intercept", "x1", "x2"], {"cov_type": "nonrobust", "use_t": True}),
            ("pf_iid", "pyfixest", "Feols", ["Intercept", '"x1"', '"x2"'], {"method": "feols", "is_iv": False, "vcov_detail": "iid", "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"}}),
        ):
            rec = json.loads(json.dumps(rec_tmpl))
            rec["library"] = lib
            rec["model_class"] = model_class
            rec["coefficients"]["names"] = coef_names
            rec["vcov"]["names"] = coef_names
            rec["coefficients"]["estimate"][0] *= scale
            rec["coefficients"]["std_error"][0] *= scale
            rec["coefficients"]["ci_low"][0] *= scale
            rec["coefficients"]["ci_high"][0] *= scale
            rec["inference"]["library_config"] = lib_cfg
            raw = _doc(rec)
            vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_tiny, "free_ols", spec_free, raw, _sha(f"tiny160_{tag}".encode()))
            with warnings.catch_warnings(record=True) as caught:
                warnings.simplefilter("always")
                rep = verify_oracle(
                    method="free_ols", frame=dec, spec=spec_free, result_raw=raw,
                    verification_id=vid, source_meta=sm_m, sample_proof=pr_m,
                    checks=("row_permutation", "ols_scale"),
                )
            runtime_warns = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
            self.assertEqual(runtime_warns, [], (tag, runtime_warns))
            for item in rep["items"]:
                self.assertEqual(item["status"], "matched", (tag, item))

        # HC2 singleton dummy column: leverage=1+eps must not emit invalid sqrt RuntimeWarning
        df_hc2 = pd.DataFrame({
            "y": y_0,
            "x1": x1_0,
            "d_single": [1.0] + [0.0] * (n - 1),
            "row_id": pd.Series(ident["row_ids"], dtype="string"),
        })
        fit_hc2 = fit_statsmodels_ols("y ~ x1 + d_single", df_hc2, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC2", "use_t": True})
        with tempfile.TemporaryDirectory() as tmp:
            rec_hc2 = save_result(fit_hc2, Path(tmp) / "hc2.json", data=df_hc2, csv_table=False)
        raw_hc2 = _doc(rec_hc2)
        spec_hc2 = {"dependent": "y", "explanatory": ["x1", "d_single"], "fixedEffects": [], "clusterBy": []}
        vid_h2, dec_h2, sm_h2, pr_h2, _ = _meta_and_proof(df_hc2, "free_ols", spec_hc2, raw_hc2, _sha(b"hc2_single"))
        with warnings.catch_warnings(record=True) as caught_h2:
            warnings.simplefilter("always")
            rep_h2 = verify_oracle(
                method="free_ols", frame=dec_h2, spec=spec_hc2, result_raw=raw_hc2,
                verification_id=vid_h2, source_meta=sm_h2, sample_proof=pr_h2, checks=(),
            )
        runtime_warns_h2 = [str(w.message) for w in caught_h2 if issubclass(w.category, RuntimeWarning)]
        self.assertEqual(runtime_warns_h2, [], runtime_warns_h2)
        se_item = next(i for i in rep_h2["items"] if i["name"] == "std_error:x1")
        self.assertEqual(se_item["status"], "not_comparable")
        self.assertEqual(se_item["reason"], "leverage_near_one")

        # IV unadjusted at 1e-160 scale: finite cov/se/diagnostics, zero RuntimeWarnings, invariants matched
        z1_0 = rng.normal(size=n)
        z2_0 = rng.normal(size=n)
        d_0 = 0.6 * z1_0 + 0.5 * z2_0 + 0.3 * x1_0 + rng.normal(scale=0.15, size=n)
        y_iv_0 = 1.5 + 2.0 * d_0 - 0.5 * x1_0 + rng.normal(scale=0.2, size=n)
        df_iv_0 = pd.DataFrame({"y": y_iv_0, "d": d_0, "x1": x1_0, "z1": z1_0, "z2": z2_0})
        df_iv_tiny = pd.DataFrame({
            "y": y_iv_0 * scale, "d": d_0 * scale, "x1": x1_0 * scale, "z1": z1_0 * scale, "z2": z2_0 * scale,
        })
        spec_iv = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "unadjusted"}
        with tempfile.TemporaryDirectory() as tmp:
            csv_iv0 = Path(tmp) / "iv0.csv"
            df_iv_0.to_csv(csv_iv0, index=False)
            obs_iv0 = _execute("iv_2sls", csv_iv0, {**spec_iv, "instrumentJustification": "tiny scale parity"}, Path(tmp) / "out_iv0")
            iv0_obj = json.loads(Path(obs_iv0["resultPath"]).read_bytes())
        for coef in iv0_obj["coefficients"]:
            if coef["term"] == "const":
                coef["estimate"] *= scale
                coef["stdError"] *= scale
                coef["confLow"] *= scale
                coef["confHigh"] *= scale
        raw_iv_tiny = _doc(iv0_obj)
        vid_iv, dec_iv, sm_iv, pr_iv, _ = _meta_and_proof(df_iv_tiny, "iv_2sls", spec_iv, raw_iv_tiny, _sha(b"iv_tiny160"))
        with warnings.catch_warnings(record=True) as caught_iv:
            warnings.simplefilter("always")
            rep_iv = verify_oracle(
                method="iv_2sls", frame=dec_iv, spec=spec_iv, result_raw=raw_iv_tiny,
                verification_id=vid_iv, source_meta=sm_iv, sample_proof=pr_iv,
                checks=("row_permutation", "irrelevant_column", "ols_scale"),
            )
        runtime_warns_iv = [str(w.message) for w in caught_iv if issubclass(w.category, RuntimeWarning)]
        self.assertEqual(runtime_warns_iv, [], runtime_warns_iv)
        for item in rep_iv["items"]:
            self.assertEqual(item["status"], "matched", item)
        for diag in rep_iv["diagnostics"]:
            self.assertEqual(diag["status"], "matched", diag)

        # Genuine variance overflow (y ~ 1e3, x ~ 1e-155 -> var ~ 3e313 > float64 max) must clear cov_ok and cov cleanly
        df_ovf = pd.DataFrame({"y": y_0 * 1e3, "x1": x1_0 * 1e-155, "x2": x2_0 * 1e-155})
        rec_ovf = json.loads(json.dumps(rec_tmpl))
        rec_ovf["inference"]["library_config"] = {"cov_type": "nonrobust", "use_t": True}
        with warnings.catch_warnings(record=True):
            warnings.simplefilter("always")
            fit_ovf = _fit_free_ols(
                df_ovf, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], [],
                rec_ovf, _ORACLE_POLICIES["builtin-free-ols-v1"],
            )
        self.assertTrue(fit_ovf["stable"])
        self.assertFalse(fit_ovf["cov_ok"])
        self.assertIsNone(fit_ovf["cov"])
        self.assertTrue(fit_ovf["infer_ok"])
        self.assertIsNone(fit_ovf["inf_reason"])
        self.assertTrue(np.isfinite(fit_ovf["se"]).all())

        # When se_direct itself overflows on all terms (no-intercept y ~ 1e160, x ~ 1e-160 -> se ~ 1e320 > float64 max), inf_reason == "statistic_unavailable"
        df_se_ovf = pd.DataFrame({"y": y_0 * 1e160, "x1": x1_0 * 1e-160, "x2": x2_0 * 1e-160})
        with warnings.catch_warnings(record=True) as caught_se_ovf:
            warnings.simplefilter("always")
            fit_se_ovf = _fit_free_ols(
                df_se_ovf, "y", ["x1", "x2"], ["x1", "x2"], False, [], [],
                rec_ovf, _ORACLE_POLICIES["builtin-free-ols-v1"],
            )
        self.assertEqual([w for w in caught_se_ovf if issubclass(w.category, RuntimeWarning)], [])
        self.assertTrue(fit_se_ovf["stable"])
        self.assertFalse(fit_se_ovf["cov_ok"])
        self.assertIsNone(fit_se_ovf["cov"])
        self.assertFalse(fit_se_ovf["infer_ok"])
        self.assertEqual(fit_se_ovf["inf_reason"], "statistic_unavailable")

    def test_tier5_free_ols_wide_k65_collinear_row_permutation(self):
        # Gap 3: n=200, k_eff=65 (intercept + 64 regressors), eps=1e-6 collinearity, HC1 -> row_permutation == "matched"
        rng = np.random.default_rng(123)
        n = 200
        k_x = 64
        x_mat = rng.normal(size=(n, k_x))
        x_mat[:, -1] = x_mat[:, 0] + 1e-6 * rng.normal(size=n)
        y = 1.0 + x_mat @ np.full(k_x, 0.1) + rng.normal(scale=0.3, size=n)
        ident = make_read_identity("c" * 64, {"format": "csv"}, range(1, n + 1))
        col_names = [f"x{j}" for j in range(k_x)]
        data_dict = {name: x_mat[:, j] for j, name in enumerate(col_names)}
        data_dict["y"] = y
        data_dict["row_id"] = pd.Series(ident["row_ids"], dtype="string")
        df = pd.DataFrame(data_dict)
        formula = "y ~ " + " + ".join(col_names)
        fit = fit_statsmodels_ols(formula, df, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC1", "use_t": True})
        with tempfile.TemporaryDirectory() as tmp:
            rec = save_result(fit, Path(tmp) / "wide65.json", data=df, csv_table=False)
        raw = _doc(rec)
        spec = {"dependent": "y", "explanatory": col_names, "fixedEffects": [], "clusterBy": []}
        vid, dec, sm_m, pr_m, _ = _meta_and_proof(df, "free_ols", spec, raw, _sha(b"wide65"))
        rep = verify_oracle(
            method="free_ols",
            frame=dec,
            spec=spec,
            result_raw=raw,
            verification_id=vid,
            source_meta=sm_m,
            sample_proof=pr_m,
            checks=("row_permutation",),
        )
        self.assertEqual(rep["executionOutcome"], "completed")
        inv = next(i for i in rep["items"] if i["name"] == "row_permutation")
        self.assertEqual(inv["status"], "matched", inv)
        fe_diag = next(d for d in rep["diagnostics"] if d["name"] == "fe_rank")
        self.assertEqual(fe_diag["status"], "matched", fe_diag)
        # Verify coefficients/std_errors agree within 1e-6 relative (statsmodels SVD vs MGS2 at cond ~ 2.74e6)
        for item in rep["items"]:
            if item["scope"] in ("coefficient", "inference"):
                self.assertIsNotNone(item["expected"], item)
                rel = item["error"]["relative"]
                self.assertLessEqual(rel if rel is not None else item["error"]["absolute"], 1e-6, item)

    def test_tier5_iv_2sls_mixed_scale_cov_overflow_clean_invariants(self):
        from killstata_econometrics_engine.verification_oracles import _ORACLE_POLICIES, _fit_free_ols, _fit_iv_2sls

        rng = np.random.default_rng(123)
        n = 36
        x1 = rng.normal(size=n)
        z1 = rng.normal(size=n)
        z2 = rng.normal(size=n)
        d = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
        y = 1.5 + 2.0 * d - 0.5 * x1 + rng.normal(scale=0.2, size=n)

        # 1) Mixed-scale IV causing cov overflow: (y~1e3, d~1e-155) and (y~1, x1~1e-160)
        df_base = pd.DataFrame({"y": y, "d": d, "x1": x1, "z1": z1, "z2": z2})
        for cov_type in ("robust", "unadjusted"):
            base_ref = _fit_iv_2sls(df_base, "y", "d", ["x1"], ["z1", "z2"], cov_type, _ORACLE_POLICIES["builtin-iv-2sls-v1"])
            cases = [
                ("y1e3_d1e-155", pd.DataFrame({"y": y * 1e3, "d": d * 1e-155, "x1": x1, "z1": z1, "z2": z2}), np.array([1e3, 1e3, 1e158])),
                ("y1_x1e-160", pd.DataFrame({"y": y, "d": d, "x1": x1 * 1e-160, "z1": z1, "z2": z2}), np.array([1.0, 1e160, 1.0])),
            ]
            for tag, df_case, scale_vec in cases:
                with self.subTest(cov_type=cov_type, tag=tag):
                    spec = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": cov_type}
                    raw = _doc({"rowsUsed": n, "covariance": cov_type, "coefficients": []})
                    vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_case, "iv_2sls", spec, raw, _sha(f"{cov_type}_{tag}".encode()))
                    with warnings.catch_warnings(record=True) as caught:
                        warnings.simplefilter("always")
                        fit = _fit_iv_2sls(dec, "y", "d", ["x1"], ["z1", "z2"], cov_type, _ORACLE_POLICIES["builtin-iv-2sls-v1"])
                        rep = verify_oracle(
                            method="iv_2sls", frame=dec, spec=spec, result_raw=raw,
                            verification_id=vid, source_meta=sm_m, sample_proof=pr_m,
                            checks=("row_permutation", "irrelevant_column", "ols_scale"),
                        )
                    rw = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
                    self.assertEqual(rw, [], (cov_type, tag, rw))
                    self.assertTrue(fit["stable"])
                    self.assertFalse(fit["cov_ok"])
                    self.assertIsNone(fit["cov"])
                    self.assertTrue(np.isfinite(fit["beta"]).all())
                    self.assertTrue(np.isfinite(fit["se"]).all())
                    self.assertTrue(np.isfinite(fit["z_stat"]).all())
                    self.assertTrue(np.isfinite(fit["p_val"]).all())
                    self.assertTrue(np.allclose(fit["beta"], base_ref["beta"] * scale_vec, rtol=1e-10, atol=1e-12))
                    self.assertTrue(np.allclose(fit["se"], base_ref["se"] * scale_vec, rtol=1e-10, atol=1e-12))
                    self.assertEqual(rep["executionOutcome"], "completed")
                    inv = {i["name"]: i for i in rep["items"] if i["scope"] == "invariant"}
                    for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                        self.assertNotEqual(inv[cname]["status"], "different", (cov_type, tag, inv[cname]))
                        self.assertEqual(inv[cname]["status"], "matched", (cov_type, tag, inv[cname]))

        # 2) iv_test on d ~ 1e-160 (df_pdis2 scaled): zero RuntimeWarnings
        df_pdis2 = pd.DataFrame({
            "x1": [1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0],
            "z1": [0.0, 0.0, 0.0, 0.0, 1.0, -1.0, 2.0, -2.0],
            "z2": [0.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            "d": np.array([0.0, 3.0, 3.0, 0.0, 1.2, -0.8, 1.9, -2.1]) * 1e-160,
            "y": [0.1, 6.2, 5.8, -0.1, 2.5, -1.4, 4.1, -3.9],
        })
        spec_pdis = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
        raw_pdis = _doc({"rowsUsed": 8, "covariance": "robust", "weakInstrument": {}, "endogeneity": {}, "overIdentification": {}})
        vid_p, dec_p, sm_p, pr_p, _ = _meta_and_proof(df_pdis2, "iv_test", spec_pdis, raw_pdis, _sha(b"pdis2_1e-160"))
        with warnings.catch_warnings(record=True) as caught_p:
            warnings.simplefilter("always")
            rep_p = verify_oracle(method="iv_test", frame=dec_p, spec=spec_pdis, result_raw=raw_pdis, verification_id=vid_p, source_meta=sm_p, sample_proof=pr_p, checks=("row_permutation", "irrelevant_column", "ols_scale"))
        rw_p = [str(w.message) for w in caught_p if issubclass(w.category, RuntimeWarning)]
        self.assertEqual(rw_p, [], rw_p)
        inv_p = {i["name"]: i for i in rep_p["items"] if i["scope"] == "invariant"}
        for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
            self.assertNotEqual(inv_p[cname]["status"], "different", inv_p[cname])

        # 3) free_ols with y ~ 1e3, x ~ 1e-155: zero RuntimeWarnings during _gram_from_scores and verify_oracle
        x2 = rng.normal(size=n)
        y_ols = 1.0 + 2.0 * x1 - 0.5 * x2 + rng.normal(scale=0.3, size=n)
        ident = make_read_identity("c" * 64, {"format": "csv"}, range(1, n + 1))
        df_ols0 = pd.DataFrame({"y": y_ols, "x1": x1, "x2": x2, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        fit_ols0 = fit_statsmodels_ols("y ~ x1 + x2", df_ols0, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "nonrobust", "use_t": True})
        with tempfile.TemporaryDirectory() as tmp:
            rec_ols = save_result(fit_ols0, Path(tmp) / "ols_ovf.json", data=df_ols0, csv_table=False)
        df_ols_ovf = pd.DataFrame({"y": y_ols * 1e3, "x1": x1 * 1e-155, "x2": x2 * 1e-155, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        spec_ols = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": []}
        raw_ols = _doc(rec_ols)
        vid_o, dec_o, sm_o, pr_o, _ = _meta_and_proof(df_ols_ovf, "free_ols", spec_ols, raw_ols, _sha(b"free_ols_ovf"))
        with warnings.catch_warnings(record=True) as caught_o:
            warnings.simplefilter("always")
            fit_o = _fit_free_ols(dec_o, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], [], rec_ols, _ORACLE_POLICIES["builtin-free-ols-v1"])
            rep_o = verify_oracle(method="free_ols", frame=dec_o, spec=spec_ols, result_raw=raw_ols, verification_id=vid_o, source_meta=sm_o, sample_proof=pr_o, checks=("row_permutation", "irrelevant_column", "ols_scale"))
        rw_o = [str(w.message) for w in caught_o if issubclass(w.category, RuntimeWarning)]
        self.assertEqual(rw_o, [], rw_o)
        self.assertTrue(fit_o["stable"])
        self.assertFalse(fit_o["cov_ok"])
        self.assertIsNone(fit_o["cov"])
        inv_o = {i["name"]: i for i in rep_o["items"] if i["scope"] == "invariant"}
        self.assertEqual(inv_o["row_permutation"]["status"], "matched")
        self.assertEqual(inv_o["irrelevant_column"]["status"], "matched")
        self.assertEqual(inv_o["ols_scale"]["status"], "matched")

    def test_tier5_extreme_uniform_scale_1e_200_and_1e_160_all_oracles(self):
        from killstata_econometrics_engine.verification_oracles import (
            _ORACLE_POLICIES,
            _estimate_did2s,
            _fit_free_ols,
            _fit_iv_2sls,
            _fit_psm_matching,
            _rdd_local_linear,
        )

        rng = np.random.default_rng(123)
        n = 40
        x1 = rng.normal(size=n)
        x2 = rng.normal(size=n)
        z1 = rng.normal(size=n)
        z2 = rng.normal(size=n)
        d = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
        y_ols = 1.0 + 2.0 * x1 - 0.5 * x2 + rng.normal(scale=0.3, size=n)
        y_iv = 1.5 + 2.0 * d - 0.5 * x1 + rng.normal(scale=0.2, size=n)

        # 1) free_ols & iv_2sls at uniform 1e-200 and 1e+160 scales
        rec_nr = {
            "library": "statsmodels",
            "vcov": {"type": "nonrobust", "detail": ""},
            "inference": {"distribution": "t", "df": float(n - 3), "ci_level": 0.95, "library_config": {"cov_type": "nonrobust", "use_t": True}},
        }
        df_ols_base = pd.DataFrame({"y": y_ols, "x1": x1, "x2": x2})
        base_ols = _fit_free_ols(df_ols_base, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], [], rec_nr, _ORACLE_POLICIES["builtin-free-ols-v1"])
        df_iv_base = pd.DataFrame({"y": y_iv, "d": d, "x1": x1, "z1": z1, "z2": z2})
        base_iv = _fit_iv_2sls(df_iv_base, "y", "d", ["x1"], ["z1", "z2"], "robust", _ORACLE_POLICIES["builtin-iv-2sls-v1"])

        for sc in (1e-200, 1e160):
            with self.subTest(oracle="free_ols", scale=sc):
                df_s = pd.DataFrame({"y": y_ols * sc, "x1": x1 * sc, "x2": x2 * sc})
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    res = _fit_free_ols(df_s, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], [], rec_nr, _ORACLE_POLICIES["builtin-free-ols-v1"])
                rw = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw, [], (sc, rw))
                self.assertTrue(res["stable"], (sc, res))
                self.assertTrue(res["identified"], (sc, res))
                self.assertAlmostEqual(float(res["beta"][0]), float(base_ols["beta"][0]) * sc, delta=abs(float(base_ols["beta"][0]) * sc) * 1e-12)
                self.assertTrue(np.allclose(res["beta"][1:], base_ols["beta"][1:], rtol=1e-12, atol=1e-12))

            with self.subTest(oracle="iv_2sls", scale=sc):
                df_ivs = pd.DataFrame({"y": y_iv * sc, "d": d * sc, "x1": x1 * sc, "z1": z1 * sc, "z2": z2 * sc})
                spec_iv = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
                raw_iv = _doc({"rowsUsed": n, "covariance": "robust", "coefficients": []})
                vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_ivs, "iv_2sls", spec_iv, raw_iv, _sha(f"iv_uni_{sc}".encode()))
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    res_iv = _fit_iv_2sls(dec, "y", "d", ["x1"], ["z1", "z2"], "robust", _ORACLE_POLICIES["builtin-iv-2sls-v1"])
                    rep_iv = verify_oracle(method="iv_2sls", frame=dec, spec=spec_iv, result_raw=raw_iv, verification_id=vid, source_meta=sm_m, sample_proof=pr_m, checks=("row_permutation", "irrelevant_column", "ols_scale"))
                rw = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw, [], (sc, rw))
                self.assertTrue(res_iv["stable"], (sc, res_iv))
                self.assertTrue(res_iv["identified"], (sc, res_iv))
                scale_vec = np.array([sc, 1.0, 1.0])
                self.assertTrue(np.allclose(res_iv["beta"], base_iv["beta"] * scale_vec, rtol=1e-12, atol=0.0))
                self.assertTrue(np.allclose(res_iv["se"], base_iv["se"] * scale_vec, rtol=1e-12, atol=0.0))
                inv_iv = {i["name"]: i for i in rep_iv["items"] if i["scope"] == "invariant"}
                for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                    self.assertEqual(inv_iv[cname]["status"], "matched", (sc, cname, inv_iv[cname]))

        # 2) did2s at 1e-160 scale: pretrend_wald & se match unscaled exactly with 0 RuntimeWarnings
        df_mp = pd.read_csv(FIXTURES / "mpdta_did.csv")
        spec_mp = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": [], "referencePeriod": -1.0,
        }
        est_mp_base = _estimate_did2s(df_mp, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", [], -1.0, _ORACLE_POLICIES["builtin-did2s-v1"])
        raw_mp_base = _doc({"rowsUsed": len(df_mp), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_mp["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        vid_mb, dec_mb, sm_mb, pr_mb, _ = _meta_and_proof(df_mp, "did2s", spec_mp, raw_mp_base, _sha(b"mp_base"))
        rep_mp_base = verify_oracle(method="did2s", frame=dec_mb, spec=spec_mp, result_raw=raw_mp_base, verification_id=vid_mb, source_meta=sm_mb, sample_proof=pr_mb)
        pre_mp_base = next(d_i for d_i in rep_mp_base["diagnostics"] if d_i["name"] == "pretrend_wald")

        df_mp_tiny = df_mp.copy()
        df_mp_tiny["lemp"] = df_mp_tiny["lemp"] * 1e-160
        raw_mp_tiny = _doc({"rowsUsed": len(df_mp_tiny), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_mp["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        vid_mt, dec_mt, sm_mt, pr_mt, _ = _meta_and_proof(df_mp_tiny, "did2s", spec_mp, raw_mp_tiny, _sha(b"mp_1e-160"))
        with warnings.catch_warnings(record=True) as caught_mp:
            warnings.simplefilter("always")
            est_mp_tiny = _estimate_did2s(dec_mt, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", [], -1.0, _ORACLE_POLICIES["builtin-did2s-v1"])
            rep_mp_tiny = verify_oracle(method="did2s", frame=dec_mt, spec=spec_mp, result_raw=raw_mp_tiny, verification_id=vid_mt, source_meta=sm_mt, sample_proof=pr_mt)
        rw_mp = [str(w.message) for w in caught_mp if issubclass(w.category, RuntimeWarning)]
        self.assertEqual(rw_mp, [], rw_mp)
        self.assertEqual(est_mp_tiny["status"], "ok")
        self.assertTrue(np.allclose(est_mp_tiny["delta"][:-1], est_mp_base["delta"][:-1] * 1e-160, rtol=1e-12, atol=0.0))
        self.assertAlmostEqual(float(est_mp_tiny["delta"][-1]), 0.0, delta=1e-172)
        self.assertTrue(np.allclose(est_mp_tiny["se"][:-1], est_mp_base["se"][:-1] * 1e-160, rtol=1e-12, atol=0.0))
        self.assertAlmostEqual(float(est_mp_tiny["se"][-1]), 0.0, delta=1e-172)
        pre_mp_tiny = next(d_i for d_i in rep_mp_tiny["diagnostics"] if d_i["name"] == "pretrend_wald")
        self.assertEqual(pre_mp_tiny["status"], "matched", pre_mp_tiny)
        self.assertAlmostEqual(pre_mp_tiny["statistic"], pre_mp_base["statistic"], delta=abs(pre_mp_base["statistic"]) * 1e-10)
        self.assertAlmostEqual(pre_mp_tiny["p"], pre_mp_base["p"], delta=1e-10)

        # 3) psm_matching at 1e-200 and 1e+160 covariate scales: exact parity & 0 RuntimeWarnings
        df_psm0 = pd.read_csv(FIXTURES / "nsw_dw_analysis.csv")
        covs_psm = ["age", "education", "re74"]
        base_psm = _fit_psm_matching(df_psm0, "re78", "treat", covs_psm, "unit_id", _ORACLE_POLICIES["builtin-psm-matching-v1"])
        self.assertEqual(base_psm["status"], "ok")
        for sc_psm in (1e-200, 1e160):
            with self.subTest(oracle="psm_matching", scale=sc_psm):
                df_psm_s = df_psm0.copy()
                for c in covs_psm:
                    df_psm_s[c] = df_psm_s[c].astype(float) * sc_psm
                with warnings.catch_warnings(record=True) as caught_psm:
                    warnings.simplefilter("always")
                    res_psm = _fit_psm_matching(df_psm_s, "re78", "treat", covs_psm, "unit_id", _ORACLE_POLICIES["builtin-psm-matching-v1"])
                rw_psm = [str(w.message) for w in caught_psm if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw_psm, [], (sc_psm, rw_psm))
                self.assertEqual(res_psm["status"], "ok", res_psm)
                self.assertEqual(res_psm["matched_count"], base_psm["matched_count"])
                self.assertAlmostEqual(res_psm["att"], base_psm["att"], delta=abs(base_psm["att"]) * 1e-10 + 1e-10)
                self.assertAlmostEqual(res_psm["post_max"], base_psm["post_max"], delta=1e-10)

        # 4) rdd_sharp local linear at 1e-200 and 1e+160 runningVar scale: not rank_deficient & 0 RuntimeWarnings
        df_rdd = pd.read_csv(FIXTURES / "rdrobust_senate.csv").dropna(subset=["vote", "margin"]).reset_index(drop=True)
        xc_0 = df_rdd["margin"].to_numpy(dtype=float)
        y_rdd = df_rdd["vote"].to_numpy(dtype=float)
        h_0 = 15.0
        est_r0, se_r0, nl_r0, nr_r0, rsn_r0 = _rdd_local_linear(xc_0, y_rdd, np.empty((len(df_rdd), 0)), h_0, 1e12)
        self.assertIsNone(rsn_r0)
        for sc_r in (1e-200, 1e160):
            with self.subTest(oracle="rdd_sharp", scale=sc_r):
                with warnings.catch_warnings(record=True) as caught_r:
                    warnings.simplefilter("always")
                    est_rs, se_rs, nl_rs, nr_rs, rsn_rs = _rdd_local_linear(xc_0 * sc_r, y_rdd, np.empty((len(df_rdd), 0)), h_0 * sc_r, 1e12)
                rw_r = [str(w.message) for w in caught_r if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw_r, [], (sc_r, rw_r))
                self.assertIsNone(rsn_rs)
                self.assertEqual((nl_rs, nr_rs), (nl_r0, nr_r0))
                self.assertAlmostEqual(est_rs, est_r0, delta=abs(est_r0) * 1e-10)
                self.assertAlmostEqual(se_rs, se_r0, delta=abs(se_r0) * 1e-10)

    def test_tier5_free_ols_crv1_tiny_scale_1e_160_1e_162_se_direct(self):
        from killstata_econometrics_engine.verification_oracles import _ORACLE_POLICIES, _fit_free_ols

        rng = np.random.default_rng(123)
        n = 100
        c1 = np.repeat(np.arange(10), 10)
        c2 = np.tile(np.arange(10), 10)
        e1 = rng.normal(size=10)[c1]
        e2 = rng.normal(size=10)[c2]
        x1 = rng.normal(size=n) + 0.5 * e1 + 0.5 * e2
        x2 = rng.normal(size=n) - 0.3 * e1 + 0.4 * e2
        y = 1.0 + 2.0 * x1 - 0.5 * x2 + e1 + e2 + rng.normal(scale=0.3, size=n)

        for cl_cols, df_cl, g_count in ((["c1"], 9.0, 10), (["c1", "c2"], 9.0, 10)):
            rec_base = {
                "schema_version": 2,
                "library": "pyfixest",
                "library_version": "0.60.0",
                "model_class": "Feols",
                "spec": "y ~ x1 + x2",
                "dependent": "y",
                "label": None,
                "coefficients": {
                    "names": ["Intercept", "x1", "x2"],
                    "estimate": [0.0, 0.0, 0.0],
                    "std_error": [0.0, 0.0, 0.0],
                    "t": [0.0, 0.0, 0.0],
                    "p": [0.0, 0.0, 0.0],
                    "ci_low": [0.0, 0.0, 0.0],
                    "ci_high": [0.0, 0.0, 0.0],
                },
                "vcov": {"names": ["Intercept", "x1", "x2"], "matrix": np.eye(3).tolist(), "type": "CRV", "detail": "CRV1"},
                "nobs": n,
                "df": {"resid": n - 3, "model": 3},
                "fixed_effects": [],
                "clusters": {"variables": cl_cols, "counts": {c: g_count for c in cl_cols}, "note": None},
                "sample": {"nobs": n, "used_rows": n, "mask": None, "mask_note": None, "index": None},
                "r2": 0.9,
                "r2_within": None,
                "environment": {"python": "3.12.13"},
                "identity": {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None},
                "analysis_sample": {"count": n, "identity_columns": [], "ordered_hash": None, "set_hash": None, "source_refs": [], "derivation_refs": [], "alignment": "unknown", "reason": "test"},
                "inference": {
                    "distribution": "t",
                    "df": df_cl,
                    "ci_level": 0.95,
                    "small_sample": {"use_correction": True, "adjust_df": True},
                    "library_config": {
                        "method": "feols", "is_iv": False, "vcov_detail": "CRV1",
                        "ssc": {"k_adj": True, "k_fixef": "nonnested", "G_adj": True, "G_df": "min"},
                    },
                },
                "evidence": {"": {"source": "unknown", "reason": "test"}},
            }
            df_0 = pd.DataFrame({"y": y, "x1": x1, "x2": x2, "c1": c1, "c2": c2})
            r1 = _fit_free_ols(df_0, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], cl_cols, rec_base, _ORACLE_POLICIES["builtin-free-ols-v1"])
            self.assertTrue(r1["cov_ok"])
            self.assertTrue(r1["infer_ok"])

            for sc in (1e-160, 1e-162):
                with self.subTest(cl_cols=cl_cols, scale=sc):
                    df_sc = pd.DataFrame({"y": y * sc, "x1": x1 * sc, "x2": x2 * sc, "c1": c1, "c2": c2})
                    scale_vec = np.array([sc, 1.0, 1.0])
                    rec_sc = json.loads(json.dumps(rec_base))
                    rec_sc["coefficients"]["estimate"] = (r1["beta"] * scale_vec).tolist()
                    rec_sc["coefficients"]["std_error"] = (r1["se"] * scale_vec).tolist()
                    rec_sc["coefficients"]["t"] = r1["t"].tolist()
                    rec_sc["coefficients"]["p"] = r1["p"].tolist()
                    rec_sc["coefficients"]["ci_low"] = (r1["ci_low"] * scale_vec).tolist()
                    rec_sc["coefficients"]["ci_high"] = (r1["ci_high"] * scale_vec).tolist()
                    raw_sc = _doc(rec_sc)
                    spec_sc = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": cl_cols}
                    vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_sc, "free_ols", spec_sc, raw_sc, _sha(f"crv1_{len(cl_cols)}_{sc}".encode()))
                    with warnings.catch_warnings(record=True) as caught:
                        warnings.simplefilter("always")
                        r_sc = _fit_free_ols(dec, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], cl_cols, rec_sc, _ORACLE_POLICIES["builtin-free-ols-v1"])
                        rep = verify_oracle(
                            method="free_ols", frame=dec, spec=spec_sc, result_raw=raw_sc,
                            verification_id=vid, source_meta=sm_m, sample_proof=pr_m,
                            checks=("row_permutation", "entity_relabel", "irrelevant_column"),
                        )
                    rw = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
                    self.assertEqual(rw, [], (cl_cols, sc, rw))
                    self.assertTrue(r_sc["cov_ok"])
                    self.assertTrue(r_sc["infer_ok"])
                    self.assertTrue(np.isfinite(r_sc["se"]).all(), r_sc["se"])
                    self.assertTrue(np.allclose(r_sc["beta"], r1["beta"] * scale_vec, rtol=1e-12, atol=0.0))
                    self.assertTrue(np.allclose(r_sc["se"], r1["se"] * scale_vec, rtol=1e-12, atol=0.0), (r_sc["se"], r1["se"] * scale_vec))
                    self.assertTrue(np.allclose(r_sc["t"], r1["t"], rtol=1e-12, atol=0.0))
                    self.assertTrue(np.allclose(r_sc["p"], r1["p"], rtol=1e-12, atol=1e-15))
                    for item in rep["items"]:
                        self.assertEqual(item["status"], "matched", (cl_cols, sc, item))

    def test_tier5_r16_free_ols_cov_overflow_preserves_finite_se_and_inference(self):
        import pyfixest as pf
        from killstata_econometrics_engine.verification_oracles import _ORACLE_POLICIES, _fit_free_ols

        rng = np.random.default_rng(321)
        n = 48
        x1 = rng.normal(size=n)
        c1 = np.repeat(np.arange(8), 6)
        y = 1.5 + 2.0 * x1 + rng.normal(scale=0.25, size=n)
        ident = make_read_identity("c" * 64, {"format": "csv"}, range(1, n + 1))

        # 1) Uniform 1e+160 HC1 (Intercept cov overflows float64, se_direct is finite)
        df_base = pd.DataFrame({"y": y, "x1": x1, "c1": c1, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        fit_hc1 = fit_statsmodels_ols("y ~ x1", df_base, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": "HC1", "use_t": True})
        with tempfile.TemporaryDirectory() as tmp:
            rec_hc1 = save_result(fit_hc1, Path(tmp) / "hc1.json", data=df_base, csv_table=False)
            fit_crv = pf.feols("y ~ x1", data=df_base, vcov={"CRV1": "c1"})
            rec_crv = save_result(fit_crv, Path(tmp) / "crv.json", data=df_base, csv_table=False)

        for tag, df_case, rec_tmpl, cl_cols, scale_vec in (
            ("uni_1e160_HC1", pd.DataFrame({"y": y * 1e160, "x1": x1 * 1e160, "c1": c1, "row_id": df_base["row_id"]}), rec_hc1, [], np.array([1e160, 1.0])),
            ("mix_1e-160_HC1", pd.DataFrame({"y": y, "x1": x1 * 1e-160, "c1": c1, "row_id": df_base["row_id"]}), rec_hc1, [], np.array([1.0, 1e160])),
            ("mix_1e-160_CRV1", pd.DataFrame({"y": y, "x1": x1 * 1e-160, "c1": c1, "row_id": df_base["row_id"]}), rec_crv, ["c1"], np.array([1.0, 1e160])),
        ):
            with self.subTest(tag=tag):
                rec = json.loads(json.dumps(rec_tmpl))
                for key in ("estimate", "std_error", "ci_low", "ci_high"):
                    rec["coefficients"][key] = (np.asarray(rec["coefficients"][key], dtype=float) * scale_vec).tolist()
                raw = _doc(rec)
                spec = {"dependent": "y", "explanatory": ["x1"], "fixedEffects": [], "clusterBy": cl_cols}
                vid, dec, sm_m, pr_m, _ = _meta_and_proof(df_case, "free_ols", spec, raw, _sha(tag.encode()))
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    fit_out = _fit_free_ols(dec, "y", ["x1"], rec["coefficients"]["names"], True, [], cl_cols, rec, _ORACLE_POLICIES["builtin-free-ols-v1"])
                    checks = ("row_permutation", "irrelevant_column", "ols_scale") if not cl_cols else ("row_permutation", "entity_relabel", "irrelevant_column")
                    rep = verify_oracle(method="free_ols", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_m, sample_proof=pr_m, checks=checks)
                rw = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw, [], (tag, rw))
                self.assertFalse(fit_out["cov_ok"])
                self.assertIsNone(fit_out["cov"])
                self.assertTrue(fit_out["infer_ok"], (tag, fit_out))
                self.assertIsNone(fit_out["inf_reason"], (tag, fit_out))
                self.assertTrue(np.isfinite(fit_out["se"]).all(), (tag, fit_out["se"]))
                for item in rep["items"]:
                    self.assertEqual(item["status"], "matched", (tag, item))

    def test_tier5_r16_did2s_covs_extreme_scales_and_nonfinite_scores(self):
        from killstata_econometrics_engine import verification_oracles as vo

        df_mp = pd.read_csv(FIXTURES / "mpdta_did.csv").copy()
        df_mp["x_cov"] = np.random.default_rng(7).normal(size=len(df_mp)) + 0.3 * (df_mp["year"] - 2003)
        pol = vo._ORACLE_POLICIES["builtin-did2s-v1"]
        spec_cov = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": ["x_cov"], "referencePeriod": -1.0,
        }
        base_est = vo._estimate_did2s(df_mp, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", ["x_cov"], -1.0, pol)
        self.assertEqual(base_est["status"], "ok")
        raw_base = _doc({"rowsUsed": len(df_mp), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_mp["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        vid_b, dec_b, sm_b, pr_b, _ = _meta_and_proof(df_mp, "did2s", spec_cov, raw_base, _sha(b"did2s_cov_base"))
        rep_b = verify_oracle(method="did2s", frame=dec_b, spec=spec_cov, result_raw=raw_base, verification_id=vid_b, source_meta=sm_b, sample_proof=pr_b)
        pre_b = next(d for d in rep_b["diagnostics"] if d["name"] == "pretrend_wald")
        self.assertEqual(pre_b["status"], "matched")

        for sc in (1e-200, 1e-160, 1e+160):
            with self.subTest(sc=sc):
                df_sc = df_mp.assign(lemp=df_mp["lemp"] * sc, x_cov=df_mp["x_cov"] * sc)
                obs_coefs = [
                    {
                        "term": "event_time::-inf" if np.isneginf(tau) else f"event_time::{tau:g}",
                        "estimate": float(base_est["delta"][j] * sc),
                        "stdError": float(base_est["se"][j] * sc),
                        "statistic": float(base_est["t_vals"][j]) if math.isfinite(tau) else None,
                        "pValue": float(base_est["p_vals"][j]) if math.isfinite(tau) else None,
                        "confLow": float(base_est["ci_low"][j] * sc),
                        "confHigh": float(base_est["ci_high"][j] * sc),
                    }
                    for j, tau in enumerate(base_est["included_rel"])
                ]
                idx0 = base_est["included_rel"].index(0.0)
                raw_sc = _doc({
                    "rowsUsed": len(df_sc),
                    "referencePeriod": -1.0,
                    "clusterCounts": {"countyreal": int(df_sc["countyreal"].nunique())},
                    "coefficients": obs_coefs,
                    "primary": {"estimate": float(base_est["delta"][idx0] * sc), "stdError": float(base_est["se"][idx0] * sc)},
                })
                vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df_sc, "did2s", spec_cov, raw_sc, _sha(f"did2s_cov_{sc}".encode()))
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    est_sc = vo._estimate_did2s(dec_s, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", ["x_cov"], -1.0, pol)
                    rep_sc = verify_oracle(method="did2s", frame=dec_s, spec=spec_cov, result_raw=raw_sc, verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s, checks=("row_permutation", "entity_relabel"))
                rw = [str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw, [], (sc, rw))
                self.assertEqual(est_sc["status"], "ok")
                self.assertTrue(np.allclose(est_sc["se"][:-1], base_est["se"][:-1] * sc, rtol=1e-10, atol=0.0), (sc, est_sc["se"], base_est["se"] * sc))
                self.assertLessEqual(abs(float(est_sc["delta"][-1])), 1e-12 * sc)
                self.assertLessEqual(abs(float(est_sc["se"][-1])), 1e-12 * sc)
                pre_sc = next(d for d in rep_sc["diagnostics"] if d["name"] == "pretrend_wald")
                self.assertEqual(pre_sc["status"], "matched", (sc, pre_sc))
                self.assertAlmostEqual(pre_sc["statistic"], pre_b["statistic"], delta=abs(pre_b["statistic"]) * 1e-8)
                for item in rep_sc["items"]:
                    if item["name"].endswith("::-inf"):
                        if item["name"].startswith(("t:", "p:")):
                            self.assertEqual(item["status"], "not_comparable")
                            self.assertEqual(item["reason"], "degenerate_zero_variance_sentinel_term")
                    else:
                        self.assertEqual(item["status"], "matched", (sc, item))

        # Also check covs=[] at 1e+160 passes row_permutation (never-treated -inf rounding noise)
        spec_nocov = {**spec_cov, "covariates": []}
        df_nocov_hi = df_mp.assign(lemp=df_mp["lemp"] * 1e+160)
        raw_nc = _doc({"rowsUsed": len(df_nocov_hi), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_nocov_hi["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        vid_nc, dec_nc, sm_nc, pr_nc, _ = _meta_and_proof(df_nocov_hi, "did2s", spec_nocov, raw_nc, _sha(b"did2s_nc_1e160"))
        rep_nc = verify_oracle(method="did2s", frame=dec_nc, spec=spec_nocov, result_raw=raw_nc, verification_id=vid_nc, source_meta=sm_nc, sample_proof=pr_nc, checks=("row_permutation",))
        self.assertEqual(next(i for i in rep_nc["items"] if i["name"] == "row_permutation")["status"], "matched")

        # Non-finite scores must return stage1_failed (never silently fabricate se=0.0 / v_gmm=zeros)
        orig_csc = vo.sparse.csc_matrix
        expected_x1_cols = int(df_mp["countyreal"].nunique()) + int(df_mp["year"].nunique())

        def _poison_x10_u1(arg, *args, **kwargs):
            mat = orig_csc(arg, *args, **kwargs)
            if vo.sparse.issparse(arg) and mat.shape == (len(df_mp), expected_x1_cols):
                mat.data[:] = np.inf
            return mat

        with patch.object(vo.sparse, "csc_matrix", side_effect=_poison_x10_u1):
            with warnings.catch_warnings(record=True):
                warnings.simplefilter("always")
                res_bad = vo._estimate_did2s(df_mp, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", ["x_cov"], -1.0, pol)
            self.assertEqual(res_bad["status"], "stage1_failed")

    def test_tier5_r16_did_static_rdd_sharp_iv_boundary_and_fnorm_inf(self):
        from killstata_econometrics_engine import verification_oracles as vo

        # 1) _fnorm([inf, 1.0]) returns inf with zero RuntimeWarnings
        with warnings.catch_warnings(record=True) as caught_fn:
            warnings.simplefilter("always")
            fn_res = vo._fnorm(np.array([np.inf, 1.0]))
        self.assertEqual([w for w in caught_fn if issubclass(w.category, RuntimeWarning)], [])
        self.assertTrue(math.isinf(fn_res) and fn_res > 0)

        # 2) did_static at x ~ 1e-200, x ~ 1e+160, y ~ 1e-200, y ~ 1e+160
        rng = np.random.default_rng(123)
        g = np.repeat([0, 1], 20)
        p = np.tile([0, 1], 20)
        x = rng.normal(size=40)
        y = 1.0 + g + p + 2.0 * g * p + 0.5 * x + rng.normal(scale=0.1, size=40)
        spec_did = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": ["x"], "covariance": "HC1"}
        base_did = vo._fit_did_static(pd.DataFrame({"y": y, "g": g, "p": p, "x": x}), "y", "g", "p", ["x"], "HC1", vo._ORACLE_POLICIES["builtin-did-static-v1"])
        for tag, y_sc, x_sc in (("x_1e-200", 1.0, 1e-200), ("x_1e160", 1.0, 1e160), ("y_1e-200", 1e-200, 1.0), ("y_1e160", 1e160, 1.0), ("both_1e-200", 1e-200, 1e-200), ("both_1e160", 1e160, 1e160)):
            with self.subTest(did_static=tag):
                df_d = pd.DataFrame({"y": y * y_sc, "g": g, "p": p, "x": x * x_sc})
                scale_vec = np.array([y_sc, y_sc, y_sc, y_sc, y_sc / x_sc])
                raw_d = _doc({
                    "rowsUsed": 40,
                    "coefficients": [
                        {
                            "term": term,
                            "estimate": float(base_did["params"][idx] * scale_vec[idx]),
                            "stdError": float(base_did["se"][idx] * scale_vec[idx]),
                            "statistic": float(base_did["t_vals"][idx]),
                            "pValue": float(base_did["p_vals"][idx]),
                            "confLow": float(base_did["ci_low"][idx] * scale_vec[idx]),
                            "confHigh": float(base_did["ci_high"][idx] * scale_vec[idx]),
                        }
                        for idx, term in enumerate(base_did["terms"])
                    ],
                })
                vid_d, dec_d, sm_d, pr_d, _ = _meta_and_proof(df_d, "did_static", spec_did, raw_d, _sha(f"did_static_{tag}".encode()))
                with warnings.catch_warnings(record=True) as caught_d:
                    warnings.simplefilter("always")
                    rep_d = verify_oracle(method="did_static", frame=dec_d, spec=spec_did, result_raw=raw_d, verification_id=vid_d, source_meta=sm_d, sample_proof=pr_d, checks=("row_permutation", "irrelevant_column"))
                rw_d = [str(w.message) for w in caught_d if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw_d, [], (tag, rw_d))
                for item in rep_d["items"]:
                    self.assertEqual(item["status"], "matched", (tag, item))

        # 3) rdd_sharp via verify_oracle at x, y ~ 1e-200 and 1e+160
        df_rdd = pd.read_csv(FIXTURES / "rdrobust_senate.csv")[["vote", "margin"]].dropna().reset_index(drop=True)
        spec_rdd = {"dependentVar": "vote", "runningVar": "margin", "cutoff": 0.0, "covariates": []}
        h0 = 15.0
        est0, se0, nl0, nr0, _ = vo._rdd_local_linear(df_rdd["margin"].to_numpy(), df_rdd["vote"].to_numpy(), np.empty((len(df_rdd), 0)), h0, 1e12)
        for tag, y_sc, x_sc in (("x_1e-200", 1.0, 1e-200), ("x_1e160", 1.0, 1e160), ("y_1e-200", 1e-200, 1.0), ("y_1e160", 1e160, 1.0), ("both_1e160", 1e160, 1e160)):
            with self.subTest(rdd_sharp=tag):
                df_r = pd.DataFrame({"vote": df_rdd["vote"] * y_sc, "margin": df_rdd["margin"] * x_sc})
                raw_r = _doc({
                    "rowsUsed": len(df_r),
                    "bandwidth": {"h": h0 * x_sc},
                    "nEffective": {"left": nl0, "right": nr0},
                    "conventional": {"estimate": float(est0 * y_sc)},
                    "robust": {"stdError": float(se0 * y_sc)},
                })
                vid_r, dec_r, sm_r, pr_r, _ = _meta_and_proof(df_r, "rdd_sharp", spec_rdd, raw_r, _sha(f"rdd_{tag}".encode()))
                with warnings.catch_warnings(record=True) as caught_r:
                    warnings.simplefilter("always")
                    rep_r = verify_oracle(method="rdd_sharp", frame=dec_r, spec=spec_rdd, result_raw=raw_r, verification_id=vid_r, source_meta=sm_r, sample_proof=pr_r, checks=("row_permutation",))
                rw_r = [str(w.message) for w in caught_r if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw_r, [], (tag, rw_r))
                items_r = {i["name"]: i for i in rep_r["items"]}
                self.assertEqual(items_r["coefficient:conventional"]["status"], "matched", (tag, items_r["coefficient:conventional"]))
                self.assertEqual(items_r["row_permutation"]["status"], "matched", (tag, items_r["row_permutation"]))
                diags_r = {d["name"]: d for d in rep_r["diagnostics"]}
                for dname in ("rdd_ik_bandwidth", "rdd_bandwidth_sensitivity", "rdd_density_continuity"):
                    self.assertEqual(diags_r[dname]["status"], "matched", (tag, dname, diags_r[dname]))

        # 4) iv_2sls exact cov overflow boundary on ols_scale (base["cov"] is None while var["cov"] is finite)
        n_iv = 36
        x1_iv = rng.normal(size=n_iv)
        z1_iv = rng.normal(size=n_iv)
        z2_iv = rng.normal(size=n_iv)
        d_iv = 0.6 * z1_iv + 0.5 * z2_iv + 0.3 * x1_iv + rng.normal(scale=0.15, size=n_iv)
        y_iv = 1.5 + 2.0 * d_iv - 0.5 * x1_iv + rng.normal(scale=0.2, size=n_iv)
        f0 = vo._fit_iv_2sls(pd.DataFrame({"y": y_iv, "d": d_iv, "x1": x1_iv, "z1": z1_iv, "z2": z2_iv}), "y", "d", ["x1"], ["z1", "z2"], "robust", vo._ORACLE_POLICIES["builtin-iv-2sls-v1"])
        s_d = (1e5 * float(f0["se"][-1])) / (math.sqrt(2.5) * 1e154)
        df_edge = pd.DataFrame({"y": y_iv * 1e5, "d": d_iv * s_d, "x1": x1_iv, "z1": z1_iv, "z2": z2_iv})
        spec_iv = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
        raw_iv = _doc({"rowsUsed": n_iv, "covariance": "robust", "coefficients": []})
        vid_iv, dec_iv, sm_iv, pr_iv, _ = _meta_and_proof(df_edge, "iv_2sls", spec_iv, raw_iv, _sha(b"iv_cov_boundary"))
        rep_iv = verify_oracle(method="iv_2sls", frame=dec_iv, spec=spec_iv, result_raw=raw_iv, verification_id=vid_iv, source_meta=sm_iv, sample_proof=pr_iv, checks=("ols_scale",))
        self.assertEqual(next(i for i in rep_iv["items"] if i["name"] == "ols_scale")["status"], "matched")

    def test_tier5_r17_fdot_nonfinite_and_partial_overflow_free_ols_iv_did_invariants(self):
        import pyfixest as pf
        from killstata_econometrics_engine import verification_oracles as vo

        # 1) Direct _fdot with [+inf, -inf] returns NaN without ValueError or RuntimeWarning
        with warnings.catch_warnings(record=True) as caught_fd:
            warnings.simplefilter("always")
            dot_val = vo._fdot(np.array([np.inf, -np.inf]), np.array([1.0, 1.0]))
        self.assertEqual([w for w in caught_fd if issubclass(w.category, RuntimeWarning)], [])
        self.assertTrue(math.isnan(dot_val))

        rng = np.random.default_rng(321)
        n = 48
        x1 = rng.normal(size=n)
        x2 = rng.normal(size=n)
        z1 = rng.normal(size=n)
        z2 = rng.normal(size=n)
        d = 0.6 * z1 + 0.5 * z2 + 0.3 * x1 + rng.normal(scale=0.15, size=n)
        y_ols = 1.5 + 2.0 * x1 - 0.5 * x2 + rng.normal(scale=0.25, size=n)
        y_iv = 1.5 + 2.0 * d - 0.5 * x1 + rng.normal(scale=0.2, size=n)
        ident = make_read_identity("c" * 64, {"format": "csv"}, range(1, n + 1))

        # 2) free_ols HC0-HC3 (with Intercept + x1~1 + x2~1e-160, y~1e160): no fsum crash, 0 RW, finite se[0..1] preserved, invariants unknown
        df_base_ols = pd.DataFrame({"y": y_ols, "x1": x1, "x2": x2, "row_id": pd.Series(ident["row_ids"], dtype="string")})
        df_mix_ols = pd.DataFrame({"y": y_ols * 1e160, "x1": x1, "x2": x2 * 1e-160, "row_id": df_base_ols["row_id"]})
        with tempfile.TemporaryDirectory() as tmp:
            for idx_cov, sm_cov in enumerate(("HC0", "HC1", "HC2", "HC3")):
                fit_sm = fit_statsmodels_ols("y ~ x1 + x2", df_base_ols, components=[("row_id", "tbl", ident["namespace"])], fit_kwargs={"cov_type": sm_cov, "use_t": True})
                rec_sm = save_result(fit_sm, Path(tmp) / f"sm_{idx_cov}.json", data=df_base_ols, csv_table=False)
                raw_sm = _doc(rec_sm)
                spec_sm = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": []}
                vid_s, dec_s, sm_m, pr_m, _ = _meta_and_proof(df_mix_ols, "free_ols", spec_sm, raw_sm, _sha(f"mix_ols_{sm_cov}".encode()))
                with warnings.catch_warnings(record=True) as caught_s:
                    warnings.simplefilter("always")
                    fit_s = vo._fit_free_ols(dec_s, "y", ["x1", "x2"], rec_sm["coefficients"]["names"], True, [], [], rec_sm, vo._ORACLE_POLICIES["builtin-free-ols-v1"])
                    rep_s = verify_oracle(method="free_ols", frame=dec_s, spec=spec_sm, result_raw=raw_sm, verification_id=vid_s, source_meta=sm_m, sample_proof=pr_m, checks=("row_permutation", "irrelevant_column", "ols_scale"))
                rw_s = [str(w.message) for w in caught_s if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw_s, [], (sm_cov, rw_s))
                self.assertTrue(fit_s["stable"])
                self.assertTrue(np.isfinite(fit_s["se"][:2]).all(), (sm_cov, fit_s["se"]))
                for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                    inv_item = next(i for i in rep_s["items"] if i["name"] == cname)
                    self.assertEqual(inv_item["status"], "unknown", (sm_cov, inv_item))
                    self.assertEqual(inv_item["reason"], "reference_test_statistics_unavailable", (sm_cov, inv_item))

            # pyfixest iid partial overflow + CRV1 partial overflow -> row_permutation == "unknown"
            c1 = np.repeat(np.arange(8), 6)
            df_pf = df_base_ols.assign(c1=c1)
            df_pf_mix = df_mix_ols.assign(c1=c1)
            for pf_tag, vcov_pf, cl_cols in (("pf_iid", "iid", []), ("pf_crv1", {"CRV1": "c1"}, ["c1"])):
                fit_pf = pf.feols("y ~ x1 + x2", data=df_pf, vcov=vcov_pf)
                rec_pf = save_result(fit_pf, Path(tmp) / f"{pf_tag}.json", data=df_pf, csv_table=False)
                raw_pf = _doc(rec_pf)
                spec_pf = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": [], "clusterBy": cl_cols}
                vid_p, dec_p, sm_p, pr_p, _ = _meta_and_proof(df_pf_mix, "free_ols", spec_pf, raw_pf, _sha(pf_tag.encode()))
                with warnings.catch_warnings(record=True) as caught_p:
                    warnings.simplefilter("always")
                    rep_p = verify_oracle(method="free_ols", frame=dec_p, spec=spec_pf, result_raw=raw_pf, verification_id=vid_p, source_meta=sm_p, sample_proof=pr_p, checks=("row_permutation",))
                rw_p = [str(w.message) for w in caught_p if issubclass(w.category, RuntimeWarning)]
                self.assertEqual(rw_p, [], (pf_tag, rw_p))
                inv_p = next(i for i in rep_p["items"] if i["name"] == "row_permutation")
                self.assertEqual(inv_p["status"], "unknown", (pf_tag, inv_p))
                self.assertEqual(inv_p["reason"], "reference_test_statistics_unavailable", (pf_tag, inv_p))

        # 3) free_ols near float64_max se (~1.5e308) + overflowing beta: zero RuntimeWarnings in ci_low/ci_high
        df_se_edge = pd.DataFrame({"y": y_ols * 1e160, "x1": x1 * 2e-149, "x2": x2 * 1e-160})
        rec_edge = {
            "library": "statsmodels",
            "vcov": {"type": "nonrobust", "detail": ""},
            "inference": {"distribution": "t", "df": float(n - 3), "ci_level": 0.95, "library_config": {"cov_type": "nonrobust", "use_t": True}},
        }
        with warnings.catch_warnings(record=True) as caught_edge:
            warnings.simplefilter("always")
            fit_edge = vo._fit_free_ols(df_se_edge, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], [], rec_edge, vo._ORACLE_POLICIES["builtin-free-ols-v1"])
        self.assertEqual([str(w.message) for w in caught_edge if issubclass(w.category, RuntimeWarning)], [])
        self.assertTrue(fit_edge["stable"])

        # 4) iv_2sls: y~1e160, d~1, x1~1e-160 (robust & unadjusted) + y~1e160, d~1e-160 (beta_d overflow): 0 crashes, 0 RW, invariants == "unknown"
        for iv_tag, df_iv_case in (
            ("partial_x1_ovf", pd.DataFrame({"y": y_iv * 1e160, "d": d, "x1": x1 * 1e-160, "z1": z1, "z2": z2})),
            ("beta_d_ovf", pd.DataFrame({"y": y_iv * 1e160, "d": d * 1e-160, "x1": x1, "z1": z1, "z2": z2})),
        ):
            for cov_type in ("robust", "unadjusted"):
                with self.subTest(iv_tag=iv_tag, cov_type=cov_type):
                    spec_iv = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": cov_type}
                    raw_iv = _doc({"rowsUsed": n, "covariance": cov_type, "coefficients": []})
                    vid_i, dec_i, sm_i, pr_i, _ = _meta_and_proof(df_iv_case, "iv_2sls", spec_iv, raw_iv, _sha(f"{iv_tag}_{cov_type}".encode()))
                    with warnings.catch_warnings(record=True) as caught_i:
                        warnings.simplefilter("always")
                        rep_i = verify_oracle(method="iv_2sls", frame=dec_i, spec=spec_iv, result_raw=raw_iv, verification_id=vid_i, source_meta=sm_i, sample_proof=pr_i, checks=("row_permutation", "irrelevant_column", "ols_scale"))
                    rw_i = [str(w.message) for w in caught_i if issubclass(w.category, RuntimeWarning)]
                    self.assertEqual(rw_i, [], (iv_tag, cov_type, rw_i))
                    self.assertEqual(rep_i["executionOutcome"], "completed")
                    for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
                        inv_i = next(item for item in rep_i["items"] if item["name"] == cname)
                        self.assertEqual(inv_i["status"], "unknown", (iv_tag, cov_type, inv_i))
                        self.assertEqual(inv_i["reason"], "reference_test_statistics_unavailable", (iv_tag, cov_type, inv_i))

        # 5) did_static partial overflow (y~1e160, x~1e-160, HC1): row_permutation & irrelevant_column == "unknown"
        g_did = np.repeat([0, 1], 20)
        p_did = np.tile([0, 1], 20)
        x_did = rng.normal(size=40)
        y_did = 1.0 + g_did + p_did + 2.0 * g_did * p_did + 0.5 * x_did + rng.normal(scale=0.1, size=40)
        df_did_ovf = pd.DataFrame({"y": y_did * 1e160, "g": g_did, "p": p_did, "x": x_did * 1e-160})
        spec_did = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": ["x"], "covariance": "HC1"}
        raw_did = _doc({"rowsUsed": 40, "coefficients": []})
        vid_d, dec_d, sm_d, pr_d, _ = _meta_and_proof(df_did_ovf, "did_static", spec_did, raw_did, _sha(b"did_static_partial_ovf"))
        with warnings.catch_warnings(record=True) as caught_d:
            warnings.simplefilter("always")
            rep_d = verify_oracle(method="did_static", frame=dec_d, spec=spec_did, result_raw=raw_did, verification_id=vid_d, source_meta=sm_d, sample_proof=pr_d, checks=("row_permutation", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_d if issubclass(w.category, RuntimeWarning)], [])
        for cname in ("row_permutation", "irrelevant_column"):
            inv_d = next(item for item in rep_d["items"] if item["name"] == cname)
            self.assertEqual(inv_d["status"], "unknown", inv_d)
            self.assertEqual(inv_d["reason"], "reference_test_statistics_unavailable", inv_d)

    def test_tier5_r17_did2s_v_gmm_boundary_and_cross_term_floor_non_masking(self):
        from killstata_econometrics_engine import verification_oracles as vo

        # 1) Exact v_gmm overflow boundary on mpdta_did.csv with x_cov: row_permutation == "matched"
        df_mp = pd.read_csv(FIXTURES / "mpdta_did.csv").copy()
        df_mp["x_cov"] = np.random.default_rng(7).normal(size=len(df_mp)) + 0.3 * (df_mp["year"] - 2003)
        pol = vo._ORACLE_POLICIES["builtin-did2s-v1"]
        e0 = vo._estimate_did2s(df_mp, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", ["x_cov"], -1.0, pol)
        s_k = (math.sqrt(sys.float_info.max) / math.sqrt(float(np.max(np.abs(e0["v_gmm"]))))) * (1.0 - 6e-16)
        df_edge = df_mp.assign(lemp=df_mp["lemp"] * s_k)
        spec_cov = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": ["x_cov"], "referencePeriod": -1.0,
        }
        raw_edge = _doc({"rowsUsed": len(df_edge), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_edge["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        vid_e, dec_e, sm_e, pr_e, _ = _meta_and_proof(df_edge, "did2s", spec_cov, raw_edge, _sha(b"did2s_vgmm_edge"))
        with warnings.catch_warnings(record=True) as caught_e:
            warnings.simplefilter("always")
            rep_e = verify_oracle(method="did2s", frame=dec_e, spec=spec_cov, result_raw=raw_edge, verification_id=vid_e, source_meta=sm_e, sample_proof=pr_e, checks=("row_permutation",))
        self.assertEqual([str(w.message) for w in caught_e if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(next(i for i in rep_e["items"] if i["name"] == "row_permutation")["status"], "matched")

        # 2) Unseen 18x6 staggered panel at 1e+155 (finite v_gmm, -inf sentinel cross-term noise): row_permutation & entity_relabel == "matched"
        rng = np.random.default_rng(2026)
        n_units, n_periods = 18, 6
        rows = []
        for u in range(n_units):
            cohort = 2002 if u < 6 else (2004 if u < 12 else None)
            fe_u = rng.normal()
            for t in range(2000, 2000 + n_periods):
                treated = 1 if (cohort is not None and t >= cohort) else 0
                rel = float(t - cohort) if cohort is not None else -math.inf
                x_c = rng.normal() + 0.2 * u + 0.1 * (t - 2000)
                tau_eff = 1.5 + 0.4 * max(0.0, rel) if treated else 0.0
                y_val = (1.0 + fe_u + 0.3 * (t - 2000) + 0.8 * x_c + tau_eff + rng.normal(scale=0.15)) * 1e155
                rows.append({"countyreal": u, "year": t, "did2s_treated": treated, "event_time": rel, "x_cov": x_c, "lemp": y_val})
        df_syn = pd.DataFrame(rows)
        raw_syn = _doc({"rowsUsed": len(df_syn), "referencePeriod": -1.0, "clusterCounts": {"countyreal": n_units}, "coefficients": [], "primary": {}})
        vid_s, dec_s, sm_s, pr_s, _ = _meta_and_proof(df_syn, "did2s", spec_cov, raw_syn, _sha(b"did2s_syn_1e155"))
        with warnings.catch_warnings(record=True) as caught_s:
            warnings.simplefilter("always")
            est_syn = vo._estimate_did2s(dec_s, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", ["x_cov"], -1.0, pol)
            rep_syn = verify_oracle(method="did2s", frame=dec_s, spec=spec_cov, result_raw=raw_syn, verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s, checks=("row_permutation", "entity_relabel"))
        self.assertEqual([str(w.message) for w in caught_s if issubclass(w.category, RuntimeWarning)], [])
        self.assertIsNotNone(est_syn["v_gmm"])
        for cname in ("row_permutation", "entity_relabel"):
            self.assertEqual(next(i for i in rep_syn["items"] if i["name"] == cname)["status"], "matched", (cname, rep_syn["items"]))

        # 3) Non-masking: +0.1% tamper on finite v_gmm entry at 1e+155 STILL returns "different"
        orig_est_fn = vo._estimate_did2s
        calls = {"n": 0}

        def _tamper_v_gmm(*args, **kwargs):
            out = orig_est_fn(*args, **kwargs)
            calls["n"] += 1
            if calls["n"] == 2 and out.get("v_gmm") is not None:
                v_bad = out["v_gmm"].copy()
                v_bad[0, 0] *= 1.001
                out["v_gmm"] = v_bad
            return out

        with patch.object(vo, "_estimate_did2s", side_effect=_tamper_v_gmm):
            rep_tamper = verify_oracle(method="did2s", frame=dec_s, spec=spec_cov, result_raw=raw_syn, verification_id=vid_s, source_meta=sm_s, sample_proof=pr_s, checks=("row_permutation",))
        self.assertEqual(next(i for i in rep_tamper["items"] if i["name"] == "row_permutation")["status"], "different")

    def test_tier5_r18_fmean_solve_triangular_hc1_errstate_and_did2s_y_scale_1e166(self):
        from killstata_econometrics_engine import verification_oracles as vo

        # 1) _fmean scaled normalization avoids OverflowError on 1e308 inputs across iv_2sls, psm_matching, and rdd_sharp
        rng = np.random.default_rng(1801)
        arr_huge = np.full(100, 1e308, dtype=float)
        self.assertTrue(math.isfinite(vo._fmean(arr_huge)))
        self.assertAlmostEqual(vo._fmean(arr_huge), 1e308, places=0)
        self.assertTrue(math.isnan(vo._fmean(np.array([np.inf, -np.inf]))))

        n_iv = 40
        z1 = rng.normal(size=n_iv)
        z2 = rng.normal(size=n_iv)
        x1 = rng.normal(size=n_iv)
        d_iv = 0.7 * z1 + 0.4 * z2 + 0.2 * x1 + rng.normal(scale=0.2, size=n_iv)
        y_iv_huge = 1e308 * (0.5 + 0.02 * d_iv - 0.01 * x1 + rng.normal(scale=0.01, size=n_iv))
        df_iv_huge = pd.DataFrame({"y": y_iv_huge, "d": d_iv, "x1": x1, "z1": z1, "z2": z2})
        spec_iv = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["x1"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
        raw_iv = _doc({"rowsUsed": n_iv, "covariance": "robust", "coefficients": []})
        vid_iv, dec_iv, sm_iv, pr_iv, _ = _meta_and_proof(df_iv_huge, "iv_2sls", spec_iv, raw_iv, _sha(b"r18_iv_1e308"))
        with warnings.catch_warnings(record=True) as caught_iv:
            warnings.simplefilter("always")
            rep_iv = verify_oracle(method="iv_2sls", frame=dec_iv, spec=spec_iv, result_raw=raw_iv, verification_id=vid_iv, source_meta=sm_iv, sample_proof=pr_iv, checks=("row_permutation", "irrelevant_column", "ols_scale"))
        self.assertEqual([str(w.message) for w in caught_iv if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_iv["executionOutcome"], "completed")

        n_psm = 40
        t_psm = np.repeat([0, 1], n_psm // 2)
        x_psm = 1e308 * (0.5 + 0.02 * t_psm + rng.normal(scale=0.01, size=n_psm))
        y_psm = 1.0 + 2.0 * t_psm + rng.normal(scale=0.2, size=n_psm)
        df_psm_huge = pd.DataFrame({"y": y_psm, "t": t_psm, "x": x_psm})
        spec_psm = {"dependentVar": "y", "treatmentVar": "t", "covariates": ["x"]}
        raw_psm = _doc({"rowsUsed": n_psm, "treatedCount": 20, "controlCount": 20, "matchedTreatedCount": 20, "unmatchedTreatedCount": 0, "reusedControlCount": 0})
        vid_psm, dec_psm, sm_psm, pr_psm, _ = _meta_and_proof(df_psm_huge, "psm_matching", spec_psm, raw_psm, _sha(b"r18_psm_1e308"))
        with warnings.catch_warnings(record=True) as caught_psm:
            warnings.simplefilter("always")
            rep_psm = verify_oracle(method="psm_matching", frame=dec_psm, spec=spec_psm, result_raw=raw_psm, verification_id=vid_psm, source_meta=sm_psm, sample_proof=pr_psm, checks=("row_permutation",))
        self.assertEqual([str(w.message) for w in caught_psm if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_psm["executionOutcome"], "completed")

        n_rdd = 60
        x_rdd = np.linspace(-1.0, 1.0, n_rdd)
        y_rdd_huge = 1e308 * (0.5 + 0.02 * (x_rdd >= 0) + 0.01 * x_rdd + rng.normal(scale=0.005, size=n_rdd))
        df_rdd_huge = pd.DataFrame({"y": y_rdd_huge, "x": x_rdd})
        spec_rdd = {"dependentVar": "y", "runningVar": "x", "cutoff": 0.0}
        raw_rdd = _doc({"rowsUsed": n_rdd, "bandwidth": {"h": 0.5}, "nEffective": {"left": 15, "right": 15}, "conventional": {"estimate": 0.0}, "robust": {"stdError": 1.0}})
        vid_rdd, dec_rdd, sm_rdd, pr_rdd, _ = _meta_and_proof(df_rdd_huge, "rdd_sharp", spec_rdd, raw_rdd, _sha(b"r18_rdd_1e308"))
        with warnings.catch_warnings(record=True) as caught_rdd:
            warnings.simplefilter("always")
            rep_rdd = verify_oracle(method="rdd_sharp", frame=dec_rdd, spec=spec_rdd, result_raw=raw_rdd, verification_id=vid_rdd, source_meta=sm_rdd, sample_proof=pr_rdd, checks=("row_permutation",))
        self.assertEqual([str(w.message) for w in caught_rdd if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_rdd["executionOutcome"], "completed")

        # 2) free_ols with n=100, y ~ 1e308 does not crash solve_triangular with ValueError
        n_ols = 100
        x_ols = rng.normal(size=n_ols)
        y_ols_unit = 0.95 + 0.04 * rng.uniform(size=n_ols)
        ident_ols = make_read_identity("d" * 64, {"format": "csv"}, range(1, n_ols + 1))
        df_ols_base = pd.DataFrame({"y": y_ols_unit, "x": x_ols, "row_id": pd.Series(ident_ols["row_ids"], dtype="string")})
        df_ols_huge = pd.DataFrame({"y": y_ols_unit * 1e308, "x": x_ols, "row_id": df_ols_base["row_id"]})
        with tempfile.TemporaryDirectory() as tmp:
            fit_ols_base = fit_statsmodels_ols("y ~ x", df_ols_base, components=[("row_id", "tbl", ident_ols["namespace"])], fit_kwargs={"cov_type": "HC1", "use_t": True})
            rec_ols_base = save_result(fit_ols_base, Path(tmp) / "ols_1e308.json", data=df_ols_base, csv_table=False)
            raw_ols_huge = _doc(rec_ols_base)
        spec_ols = {"dependent": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}
        vid_o, dec_o, sm_o, pr_o, _ = _meta_and_proof(df_ols_huge, "free_ols", spec_ols, raw_ols_huge, _sha(b"r18_free_ols_1e308"))
        with warnings.catch_warnings(record=True) as caught_o:
            warnings.simplefilter("always")
            rep_o = verify_oracle(method="free_ols", frame=dec_o, spec=spec_ols, result_raw=raw_ols_huge, verification_id=vid_o, source_meta=sm_o, sample_proof=pr_o, checks=("row_permutation", "irrelevant_column", "ols_scale"))
        self.assertEqual([str(w.message) for w in caught_o if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_o["executionOutcome"], "completed")
        for cname in ("row_permutation", "irrelevant_column", "ols_scale"):
            self.assertEqual(next(i for i in rep_o["items"] if i["name"] == cname)["status"], "unknown")

        # 3) HC1 near float64_max (HC0 finite, sqrt(n/(n-k)) * HC0 > float64_max) emits zero RuntimeWarnings
        n_hc = 48
        x1_hc = rng.normal(size=n_hc)
        x2_hc = rng.normal(size=n_hc)
        y_hc = 1.5 + 2.0 * x1_hc - 0.5 * x2_hc + rng.normal(scale=0.25, size=n_hc)
        df_hc_base = pd.DataFrame({"y": y_hc, "x1": x1_hc, "x2": x2_hc})
        rec_hc = {"library": "statsmodels", "vcov": {"type": "HC1", "detail": ""}, "inference": {"distribution": "t", "df": float(n_hc - 3), "ci_level": 0.95, "library_config": {"cov_type": "HC1", "use_t": True}}}
        fit_hc0 = vo._fit_free_ols(df_hc_base, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], [], {**rec_hc, "vcov": {"type": "HC0", "detail": ""}, "inference": {**rec_hc["inference"], "library_config": {"cov_type": "HC0", "use_t": True}}}, vo._ORACLE_POLICIES["builtin-free-ols-v1"])
        se_x2_hc0 = float(fit_hc0["se"][2])
        x2_scale_hc = (1e160 * se_x2_hc0) / (sys.float_info.max * 0.985)
        df_hc_edge = pd.DataFrame({"y": y_hc * 1e160, "x1": x1_hc, "x2": x2_hc * x2_scale_hc})
        with warnings.catch_warnings(record=True) as caught_hc:
            warnings.simplefilter("always")
            fit_hc1 = vo._fit_free_ols(df_hc_edge, "y", ["x1", "x2"], ["Intercept", "x1", "x2"], True, [], [], rec_hc, vo._ORACLE_POLICIES["builtin-free-ols-v1"])
        self.assertEqual([str(w.message) for w in caught_hc if issubclass(w.category, RuntimeWarning)], [])
        self.assertTrue(fit_hc1["stable"])

        # 4) verify_did2s at y_scale >= 1.2e166 (absorbed entity baseline) with finite v_gmm does not collapse v_floor to 1e-7
        rows_166 = []
        for u in range(18):
            cohort = 2002 if u < 6 else (2004 if u < 12 else None)
            base_u = (1.2 + 0.05 * (u % 3)) * 1e166
            for t in range(2000, 2006):
                treated = 1 if (cohort is not None and t >= cohort) else 0
                rel = float(t - cohort) if cohort is not None else -math.inf
                x_c = rng.normal() + 0.2 * u + 0.1 * (t - 2000)
                tau_eff = 1.5 + 0.4 * max(0.0, rel) if treated else 0.0
                y_val = base_u + (0.3 * (t - 2000) + 0.8 * x_c + tau_eff + rng.normal(scale=0.15)) * 1e153
                rows_166.append({"countyreal": u, "year": t, "did2s_treated": treated, "event_time": rel, "x_cov": x_c, "lemp": y_val})
        df_166 = pd.DataFrame(rows_166)
        spec_166 = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": ["x_cov"], "referencePeriod": -1.0,
        }
        raw_166 = _doc({"rowsUsed": len(df_166), "referencePeriod": -1.0, "clusterCounts": {"countyreal": 18}, "coefficients": [], "primary": {}})
        vid_166, dec_166, sm_166, pr_166, _ = _meta_and_proof(df_166, "did2s", spec_166, raw_166, _sha(b"r18_did2s_1e166"))
        with warnings.catch_warnings(record=True) as caught_166:
            warnings.simplefilter("always")
            est_166 = vo._estimate_did2s(dec_166, "lemp", "did2s_treated", "countyreal", "year", "event_time", "countyreal", ["x_cov"], -1.0, vo._ORACLE_POLICIES["builtin-did2s-v1"])
            rep_166 = verify_oracle(method="did2s", frame=dec_166, spec=spec_166, result_raw=raw_166, verification_id=vid_166, source_meta=sm_166, sample_proof=pr_166, checks=("row_permutation", "entity_relabel"))
        self.assertEqual([str(w.message) for w in caught_166 if issubclass(w.category, RuntimeWarning)], [])
        self.assertIsNotNone(est_166["v_gmm"])
        for cname in ("row_permutation", "entity_relabel"):
            self.assertEqual(next(i for i in rep_166["items"] if i["name"] == cname)["status"], "matched", (cname, rep_166["items"]))

    def test_tier5_r19_ldexp_clamp_2_pow_1023_did_rdd_fe_did2s(self):
        import pyfixest as pf

        rng = np.random.default_rng(1902)

        # 1) ldexp clamp (>= 2**1023, 1e308) across did_static, rdd_sharp, 2-way FE free_ols, and did2s with covariates
        g_did = np.repeat([0, 1], 20)
        p_did = np.tile([0, 1], 20)
        x_did = rng.normal(size=40)
        y_did = 1e308 * (0.5 + 0.1 * g_did + 0.1 * p_did + 0.2 * (g_did * p_did) + 0.05 * x_did)
        df_did = pd.DataFrame({"y": y_did, "g": g_did, "p": p_did, "x": x_did})
        spec_did = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": ["x"], "covariance": "HC1"}
        raw_did = _doc({"rowsUsed": 40, "coefficients": []})
        vid_d, dec_d, sm_d, pr_d, _ = _meta_and_proof(df_did, "did_static", spec_did, raw_did, _sha(b"r19_did_1e308"))
        with warnings.catch_warnings(record=True) as caught_did:
            warnings.simplefilter("always")
            rep_did = verify_oracle(method="did_static", frame=dec_d, spec=spec_did, result_raw=raw_did, verification_id=vid_d, source_meta=sm_d, sample_proof=pr_d, checks=("row_permutation", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_did if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_did["executionOutcome"], "completed")

        n_rdd = 60
        x_rdd = np.linspace(-1.0, 1.0, n_rdd)
        y_rdd = np.where(np.arange(n_rdd) % 2 == 0, 1e308, -1e308)
        df_rdd = pd.DataFrame({"y": y_rdd, "x": x_rdd})
        spec_rdd = {"dependentVar": "y", "runningVar": "x", "cutoff": 0.0}
        raw_rdd = _doc({"rowsUsed": n_rdd, "bandwidth": {"h": 0.5}, "nEffective": {"left": 15, "right": 15}, "conventional": {"estimate": 0.0}, "robust": {"stdError": 1.0}})
        vid_r, dec_r, sm_r, pr_r, _ = _meta_and_proof(df_rdd, "rdd_sharp", spec_rdd, raw_rdd, _sha(b"r19_rdd_pm1e308"))
        with warnings.catch_warnings(record=True) as caught_rdd:
            warnings.simplefilter("always")
            rep_rdd = verify_oracle(method="rdd_sharp", frame=dec_r, spec=spec_rdd, result_raw=raw_rdd, verification_id=vid_r, source_meta=sm_r, sample_proof=pr_r, checks=("row_permutation",))
        self.assertEqual([str(w.message) for w in caught_rdd if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_rdd["executionOutcome"], "completed")

        n_fe = 48
        u_fe = np.repeat(np.arange(8), 6)
        t_fe = np.tile(np.arange(6), 8)
        x_fe = rng.normal(size=n_fe) + 0.2 * u_fe + 0.1 * t_fe
        y_fe = np.where(np.arange(n_fe) % 2 == 0, 1e308, -1e308)
        ident_fe = make_read_identity("a" * 64, {"format": "csv"}, range(1, n_fe + 1))
        df_fe_base = pd.DataFrame({"y": rng.normal(size=n_fe), "x": x_fe, "unit": u_fe, "year": t_fe, "row_id": pd.Series(ident_fe["row_ids"], dtype="string")})
        df_fe_huge = df_fe_base.assign(y=y_fe)
        with tempfile.TemporaryDirectory() as tmp:
            fit_fe = pf.feols("y ~ x | unit + year", data=df_fe_base, vcov={"CRV1": "unit"})
            rec_fe = save_result(fit_fe, Path(tmp) / "fe_1e308.json", data=df_fe_base, csv_table=False)
        raw_fe = _doc(rec_fe)
        spec_fe = {"dependent": "y", "explanatory": ["x"], "fixedEffects": ["unit", "year"], "clusterBy": ["unit"]}
        vid_fe, dec_fe, sm_fe, pr_fe, _ = _meta_and_proof(df_fe_huge, "free_ols", spec_fe, raw_fe, _sha(b"r19_fe_1e308"))
        with warnings.catch_warnings(record=True) as caught_fe:
            warnings.simplefilter("always")
            rep_fe = verify_oracle(method="free_ols", frame=dec_fe, spec=spec_fe, result_raw=raw_fe, verification_id=vid_fe, source_meta=sm_fe, sample_proof=pr_fe, checks=("row_permutation", "entity_relabel", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_fe if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_fe["executionOutcome"], "completed")

        df_mp = pd.read_csv(FIXTURES / "mpdta_did.csv").copy()
        df_mp["x_cov"] = rng.normal(size=len(df_mp)) + 0.3 * (df_mp["year"] - 2003)
        df_mp["lemp"] = np.where(np.arange(len(df_mp)) % 2 == 0, 1e308, -1e308)
        spec_d2s = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": ["x_cov"], "referencePeriod": -1.0,
        }
        raw_d2s = _doc({"rowsUsed": len(df_mp), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_mp["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        vid_d2s, dec_d2s, sm_d2s, pr_d2s, _ = _meta_and_proof(df_mp, "did2s", spec_d2s, raw_d2s, _sha(b"r19_d2s_1e308"))
        with warnings.catch_warnings(record=True) as caught_d2s:
            warnings.simplefilter("always")
            rep_d2s = verify_oracle(method="did2s", frame=dec_d2s, spec=spec_d2s, result_raw=raw_d2s, verification_id=vid_d2s, source_meta=sm_d2s, sample_proof=pr_d2s)
        self.assertEqual([str(w.message) for w in caught_d2s if issubclass(w.category, RuntimeWarning)], [])
        self.assertIn(rep_d2s["executionOutcome"], ("completed", "failed"))

    def test_tier5_r19_free_ols_crv1_cluster_fsum_overflow(self):
        import pyfixest as pf

        rng = np.random.default_rng(1903)
        n_cl = 400
        cl_4 = np.repeat(np.arange(4), 100)
        x_cl = np.tile([1.0, -1.0], 200)
        y_cl = np.where(cl_4 < 2, 1e308, -1e308)
        ident_cl = make_read_identity("b" * 64, {"format": "csv"}, range(1, n_cl + 1))
        df_cl_base = pd.DataFrame({"y": rng.normal(size=n_cl), "x": x_cl, "cl": cl_4, "row_id": pd.Series(ident_cl["row_ids"], dtype="string")})
        df_cl_huge = df_cl_base.assign(y=y_cl)
        with tempfile.TemporaryDirectory() as tmp:
            fit_cl = pf.feols("y ~ x", data=df_cl_base, vcov={"CRV1": "cl"})
            rec_cl = save_result(fit_cl, Path(tmp) / "cl_1e308.json", data=df_cl_base, csv_table=False)
        raw_cl = _doc(rec_cl)
        spec_cl = {"dependent": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": ["cl"]}
        vid_cl, dec_cl, sm_cl, pr_cl, _ = _meta_and_proof(df_cl_huge, "free_ols", spec_cl, raw_cl, _sha(b"r19_crv1_fsum"))
        with warnings.catch_warnings(record=True) as caught_cl:
            warnings.simplefilter("always")
            rep_cl = verify_oracle(method="free_ols", frame=dec_cl, spec=spec_cl, result_raw=raw_cl, verification_id=vid_cl, source_meta=sm_cl, sample_proof=pr_cl, checks=("row_permutation", "entity_relabel", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_cl if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_cl["executionOutcome"], "completed")
        for cname in ("row_permutation", "entity_relabel", "irrelevant_column"):
            inv_c = next(i for i in rep_cl["items"] if i["name"] == cname)
            self.assertEqual(inv_c["status"], "unknown", inv_c)
            self.assertEqual(inv_c["reason"], "reference_test_statistics_unavailable", inv_c)

    def test_tier5_r19_psm_matching_y_1e308_fmean_and_nonfinite_unknown(self):
        from killstata_econometrics_engine import verification_oracles as vo

        rng = np.random.default_rng(1904)
        n_psm = 40
        t_psm = np.repeat([0, 1], n_psm // 2)
        x_psm = rng.normal(size=n_psm)
        y_psm_hi = 1e308 * (0.5 + 0.4 * t_psm + 0.1 * rng.uniform(size=n_psm))
        df_psm_hi = pd.DataFrame({"y": y_psm_hi, "t": t_psm, "x": x_psm})
        spec_psm = {"dependentVar": "y", "treatmentVar": "t", "covariates": ["x"]}
        raw_psm_hi = _doc({"rowsUsed": n_psm, "treatedCount": 20, "controlCount": 20, "matchedTreatedCount": 20, "unmatchedTreatedCount": 0, "reusedControlCount": 0})
        vid_p1, dec_p1, sm_p1, pr_p1, _ = _meta_and_proof(df_psm_hi, "psm_matching", spec_psm, raw_psm_hi, _sha(b"r19_psm_hi"))
        with warnings.catch_warnings(record=True) as caught_p1:
            warnings.simplefilter("always")
            rep_p1 = verify_oracle(method="psm_matching", frame=dec_p1, spec=spec_psm, result_raw=raw_psm_hi, verification_id=vid_p1, source_meta=sm_p1, sample_proof=pr_p1, checks=("row_permutation", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_p1 if issubclass(w.category, RuntimeWarning)], [])
        att_p1 = next(i for i in rep_p1["items"] if i["name"] == "att")
        self.assertIsNotNone(att_p1["expected"])
        self.assertTrue(math.isfinite(att_p1["expected"]))
        for cname in ("row_permutation", "irrelevant_column"):
            self.assertEqual(next(i for i in rep_p1["items"] if i["name"] == cname)["status"], "matched")

        # Opposite-sign +-1e308 causes genuine att overflow (inf) -> invariants must be "unknown", never false "different"
        y_psm_inf = np.where(t_psm == 1, 1e308, -1e308)
        df_psm_inf = pd.DataFrame({"y": y_psm_inf, "t": t_psm, "x": x_psm})
        vid_p2, dec_p2, sm_p2, pr_p2, _ = _meta_and_proof(df_psm_inf, "psm_matching", spec_psm, raw_psm_hi, _sha(b"r19_psm_inf"))
        with warnings.catch_warnings(record=True) as caught_p2:
            warnings.simplefilter("always")
            rep_p2 = verify_oracle(method="psm_matching", frame=dec_p2, spec=spec_psm, result_raw=raw_psm_hi, verification_id=vid_p2, source_meta=sm_p2, sample_proof=pr_p2, checks=("row_permutation", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_p2 if issubclass(w.category, RuntimeWarning)], [])
        for cname in ("row_permutation", "irrelevant_column"):
            inv_p2 = next(i for i in rep_p2["items"] if i["name"] == cname)
            self.assertEqual(inv_p2["status"], "unknown", inv_p2)
            self.assertEqual(inv_p2["reason"], "reference_test_statistics_unavailable", inv_p2)

        # Non-masking: genuine finite att mismatch in psm_matching still returns "different"
        real_psm_fit = vo._fit_psm_matching
        psm_calls = {"n": 0}

        def _tamper_psm(*args, **kwargs):
            out = real_psm_fit(*args, **kwargs)
            psm_calls["n"] += 1
            if psm_calls["n"] == 2 and out.get("status") == "ok":
                out = dict(out)
                out["att"] = out["att"] + 1e306
            return out

        with patch.object(vo, "_fit_psm_matching", side_effect=_tamper_psm):
            rep_psm_bad = verify_oracle(method="psm_matching", frame=dec_p1, spec=spec_psm, result_raw=raw_psm_hi, verification_id=vid_p1, source_meta=sm_p1, sample_proof=pr_p1, checks=("row_permutation",))
        self.assertEqual(next(i for i in rep_psm_bad["items"] if i["name"] == "row_permutation")["status"], "different")

    def test_tier5_r19_rdd_sharp_x_minus_cutoff_overflow_zero_warnings(self):
        rng = np.random.default_rng(1905)
        for tag_xc, x_xc in (
            ("one_sided", np.linspace(0.5e308, 1.5e308, 40)),
            ("two_sided", np.concatenate([np.linspace(-1.5e308, -1.01e308, 20), np.linspace(0.5e308, 1.5e308, 20)])),
        ):
            with self.subTest(tag_xc=tag_xc):
                df_xc = pd.DataFrame({"y": rng.normal(size=len(x_xc)), "x": x_xc})
                spec_xc = {"dependentVar": "y", "runningVar": "x", "cutoff": -1e308}
                raw_xc = _doc({"rowsUsed": len(x_xc), "bandwidth": {"h": 0.6e308}, "nEffective": {"left": 10, "right": 10}, "conventional": {"estimate": 0.0}, "robust": {"stdError": 1.0}})
                vid_xc, dec_xc, sm_xc, pr_xc, _ = _meta_and_proof(df_xc, "rdd_sharp", spec_xc, raw_xc, _sha(f"r19_xc_{tag_xc}".encode()))
                with warnings.catch_warnings(record=True) as caught_xc:
                    warnings.simplefilter("always")
                    rep_xc = verify_oracle(method="rdd_sharp", frame=dec_xc, spec=spec_xc, result_raw=raw_xc, verification_id=vid_xc, source_meta=sm_xc, sample_proof=pr_xc, checks=("row_permutation",))
                self.assertEqual([str(w.message) for w in caught_xc if issubclass(w.category, RuntimeWarning)], [], tag_xc)
                self.assertEqual(rep_xc["executionOutcome"], "completed")

    def test_tier5_r20_psm_asymmetric_1p5e308_covariate_zero_warnings(self):
        rng = np.random.default_rng(2001)
        n = 40
        t = np.repeat([0, 1], n // 2)
        x_asym = np.where(np.arange(n) % 3 == 0, 1.5e308, np.where(np.arange(n) % 3 == 1, -1.5e308, -1.4e308))
        y = 1.0 + 2.0 * t + rng.normal(scale=0.1, size=n)
        df = pd.DataFrame({"y": y, "t": t, "x": x_asym})
        spec = {"dependentVar": "y", "treatmentVar": "t", "covariates": ["x"]}
        raw = _doc({"rowsUsed": n, "treatedCount": 20, "controlCount": 20, "matchedTreatedCount": 20, "unmatchedTreatedCount": 0, "reusedControlCount": 0})
        vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "psm_matching", spec, raw, _sha(b"r20_psm_asym"))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            rep = verify_oracle(method="psm_matching", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep["executionOutcome"], "completed")
        att = next(i for i in rep["items"] if i["name"] == "att")
        self.assertIsNotNone(att["expected"])
        self.assertTrue(math.isfinite(att["expected"]))
        for cname in ("row_permutation", "irrelevant_column"):
            self.assertEqual(next(i for i in rep["items"] if i["name"] == cname)["status"], "matched")

    def test_tier5_r20_fnorm_1e308_regressors_across_did_iv_did2s_free_ols_rdd(self):
        from killstata_econometrics_engine import verification_oracles as vo

        rng = np.random.default_rng(2002)

        # 1) did_static: full-rank c = +-1e308 and +-1.7e308 with y ~ 0.5e308
        n_did = 40
        g_did = np.repeat([0, 1], n_did // 2)
        p_did = np.tile([0, 1], n_did // 2)
        c_unit = np.where(np.arange(n_did) % 3 == 0, 1.0, np.where(np.arange(n_did) % 3 == 1, -1.0, 0.35 * np.sin(np.arange(n_did))))
        y_did_u = 0.2 + 0.1 * g_did + 0.1 * p_did + 0.2 * g_did * p_did + 0.3 * c_unit + 0.05 * rng.normal(size=n_did)
        y_did_u = y_did_u / float(np.max(np.abs(y_did_u)))
        for sc_c in (1e308, 1.7e308):
            with self.subTest(did_static=sc_c):
                df_did = pd.DataFrame({"y": 0.5e308 * y_did_u, "g": g_did, "p": p_did, "c": c_unit * sc_c})
                spec_did = {"dependentVar": "y", "groupVar": "g", "postVar": "p", "covariates": ["c"], "covariance": "HC1"}
                raw_did = _doc({"rowsUsed": n_did, "coefficients": []})
                vid_d, dec_d, sm_d, pr_d, _ = _meta_and_proof(df_did, "did_static", spec_did, raw_did, _sha(f"r20_did_{sc_c}".encode()))
                with warnings.catch_warnings(record=True) as caught_d:
                    warnings.simplefilter("always")
                    rep_d = verify_oracle(method="did_static", frame=dec_d, spec=spec_did, result_raw=raw_did, verification_id=vid_d, source_meta=sm_d, sample_proof=pr_d, checks=("row_permutation", "irrelevant_column"))
                self.assertEqual([str(w.message) for w in caught_d if issubclass(w.category, RuntimeWarning)], [])
                self.assertEqual(next(d for d in rep_d["diagnostics"] if d["name"] == "fe_rank")["status"], "matched")
                coef_c = next(i for i in rep_d["items"] if i["name"] == "coefficient:c")
                self.assertIsNotNone(coef_c["expected"])
                self.assertTrue(abs(coef_c["expected"]) > 0.05)
                for cname in ("row_permutation", "irrelevant_column"):
                    self.assertEqual(next(i for i in rep_d["items"] if i["name"] == cname)["status"], "matched")

        # 2) iv_2sls: full-rank c = +-1e308, d = +-1e308, z = +-1e308, y ~ 0.5e308
        n_iv = 40
        z1_u = np.sin(np.arange(n_iv) * 0.9)
        z2_u = np.cos(np.arange(n_iv) * 1.3)
        c1_u = np.where(np.arange(n_iv) % 3 == 0, 1.0, np.where(np.arange(n_iv) % 3 == 1, -1.0, -0.8))
        d_u = 0.5 * z1_u + 0.4 * z2_u + 0.2 * c1_u + 0.05 * rng.normal(size=n_iv)
        d_u = d_u / float(np.max(np.abs(d_u)))
        y_iv = 0.5e308 * (0.4 * d_u + 0.2 * c1_u + 0.05 * rng.normal(size=n_iv))
        df_iv = pd.DataFrame({"y": y_iv, "d": d_u * 1e308, "c": c1_u * 1e308, "z1": z1_u * 1e308, "z2": z2_u * 1e308})
        spec_iv = {"dependentVar": "y", "treatmentVar": "d", "covariates": ["c"], "instrumentVars": ["z1", "z2"], "covariance": "robust"}
        raw_iv = _doc({"rowsUsed": n_iv, "covariance": "robust", "coefficients": []})
        vid_i, dec_i, sm_i, pr_i, _ = _meta_and_proof(df_iv, "iv_2sls", spec_iv, raw_iv, _sha(b"r20_iv_1e308"))
        with warnings.catch_warnings(record=True) as caught_i:
            warnings.simplefilter("always")
            rep_i = verify_oracle(method="iv_2sls", frame=dec_i, spec=spec_iv, result_raw=raw_iv, verification_id=vid_i, source_meta=sm_i, sample_proof=pr_i, checks=("row_permutation", "irrelevant_column", "ols_scale"))
        self.assertEqual([str(w.message) for w in caught_i if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(next(d for d in rep_i["diagnostics"] if d["name"] == "iv_rank")["status"], "matched")
        coef_d = next(i for i in rep_i["items"] if i["name"] == "coefficient:d")
        self.assertIsNotNone(coef_d["expected"])
        self.assertTrue(abs(coef_d["expected"]) > 0.1)
        for cname in ("row_permutation", "irrelevant_column"):
            self.assertEqual(next(i for i in rep_i["items"] if i["name"] == cname)["status"], "matched")

        # 3) did2s: cov1 = +-1.7e308 with y ~ 1e305 (completed + matched) and y ~ 0.5e308 (0 RuntimeWarnings)
        df_mp_base = pd.read_csv(FIXTURES / "mpdta_did.csv").copy()
        cov_mp = np.sin(np.arange(len(df_mp_base)) * 0.7) + 0.3 * (df_mp_base["year"] - 2003)
        cov_mp = cov_mp / float(np.max(np.abs(cov_mp)))
        df_mp_base["x_cov"] = cov_mp * 1.7e308
        spec_d2s = {
            "dependentVar": "lemp", "treatmentVar": "did2s_treated",
            "entityVar": "countyreal", "timeVar": "year",
            "relativeTimeVar": "event_time", "clusterVar": "countyreal",
            "covariates": ["x_cov"], "referencePeriod": -1.0,
        }
        df_mp = df_mp_base.assign(lemp=df_mp_base["lemp"] * 1e304)
        raw_d2s = _doc({"rowsUsed": len(df_mp), "referencePeriod": -1.0, "clusterCounts": {"countyreal": int(df_mp["countyreal"].nunique())}, "coefficients": [], "primary": {}})
        vid_2, dec_2, sm_2, pr_2, _ = _meta_and_proof(df_mp, "did2s", spec_d2s, raw_d2s, _sha(b"r20_did2s_1p7e308"))
        with warnings.catch_warnings(record=True) as caught_2:
            warnings.simplefilter("always")
            rep_2 = verify_oracle(method="did2s", frame=dec_2, spec=spec_d2s, result_raw=raw_d2s, verification_id=vid_2, source_meta=sm_2, sample_proof=pr_2, checks=("row_permutation", "entity_relabel"))
        self.assertEqual([str(w.message) for w in caught_2 if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_2["executionOutcome"], "completed")
        self.assertEqual(next(d for d in rep_2["diagnostics"] if d["name"] == "pretrend_wald")["status"], "matched")
        for cname in ("row_permutation", "entity_relabel"):
            self.assertEqual(next(i for i in rep_2["items"] if i["name"] == cname)["status"], "matched")

        df_mp_hi = df_mp_base.assign(lemp=df_mp_base["lemp"] * 0.5e307)
        vid_2h, dec_2h, sm_2h, pr_2h, _ = _meta_and_proof(df_mp_hi, "did2s", spec_d2s, raw_d2s, _sha(b"r20_did2s_hi"))
        with warnings.catch_warnings(record=True) as caught_2h:
            warnings.simplefilter("always")
            rep_2h = verify_oracle(method="did2s", frame=dec_2h, spec=spec_d2s, result_raw=raw_d2s, verification_id=vid_2h, source_meta=sm_2h, sample_proof=pr_2h, checks=("row_permutation",))
        self.assertEqual([str(w.message) for w in caught_2h if issubclass(w.category, RuntimeWarning)], [])
        self.assertIn(rep_2h["executionOutcome"], ("completed", "failed"))

        # 4) free_ols: no-FE x=+-1e308, 1-FE x=+-1e308, 2-FE asymmetric x=+-1.5e308, plus absorbed x=unit*1e308
        n_ols = 48
        u_ols = np.repeat(np.arange(8), 6)
        t_ols = np.tile(np.arange(6), 8)
        x_ols_u = np.where(np.arange(n_ols) % 5 == 0, 1.0, np.where(np.arange(n_ols) % 5 == 1, -1.0, -0.93))
        y_ols_raw = 0.4 * x_ols_u + 0.1 * u_ols + 0.05 * t_ols + 0.02 * rng.normal(size=n_ols)
        y_ols = (y_ols_raw / float(np.max(np.abs(y_ols_raw)))) * 0.5e307
        rec_ols_nofe = {
            "schema_version": 2, "library": "statsmodels", "library_version": "0.15.0", "model_class": "OLS",
            "spec": "y ~ x", "dependent": "y", "label": None,
            "coefficients": {"names": ["Intercept", "x"], "estimate": [0.0, 0.2], "std_error": [1.0, 1.0], "t": [0.0, 0.2], "p": [1.0, 0.8], "ci_low": [-1.0, -1.0], "ci_high": [1.0, 1.0]},
            "vcov": {"names": ["Intercept", "x"], "matrix": [[1.0, 0.0], [0.0, 1.0]], "type": "nonrobust", "detail": None},
            "nobs": n_ols, "df": {"resid": float(n_ols - 2), "model": 1.0}, "fixed_effects": [], "clusters": {"variables": [], "counts": {}, "note": None},
            "sample": {"nobs": n_ols, "used_rows": n_ols, "mask": None, "mask_note": None, "index": None},
            "r2": 0.5, "r2_within": None, "environment": {"python": "3.12.13"},
            "identity": {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None},
            "analysis_sample": {"count": n_ols, "identity_columns": [], "ordered_hash": None, "set_hash": None, "source_refs": [], "derivation_refs": [], "alignment": "unknown", "reason": "test"},
            "inference": {"distribution": "t", "df": float(n_ols - 2), "ci_level": 0.95, "small_sample": {"use_correction": None, "adjust_df": None}, "library_config": {"cov_type": "nonrobust", "use_t": True}},
            "evidence": {"": {"source": "unknown", "reason": "test"}},
        }
        raw_nofe = _doc(rec_ols_nofe)
        df_nofe = pd.DataFrame({"y": y_ols, "x": x_ols_u * 1e308})
        spec_nofe = {"dependent": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}
        vid_nf, dec_nf, sm_nf, pr_nf, _ = _meta_and_proof(df_nofe, "free_ols", spec_nofe, raw_nofe, _sha(b"r20_nofe_1e308"))
        with warnings.catch_warnings(record=True) as caught_nf:
            warnings.simplefilter("always")
            rep_nf = verify_oracle(method="free_ols", frame=dec_nf, spec=spec_nofe, result_raw=raw_nofe, verification_id=vid_nf, source_meta=sm_nf, sample_proof=pr_nf, checks=("row_permutation", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_nf if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(next(d for d in rep_nf["diagnostics"] if d["name"] == "fe_rank")["status"], "matched")
        self.assertEqual(next(i for i in rep_nf["items"] if i["name"] == "row_permutation")["status"], "matched")

        rec_ols_fe = json.loads(raw_nofe)
        rec_ols_fe["library"] = "pyfixest"
        rec_ols_fe["library_version"] = "0.60.0"
        rec_ols_fe["model_class"] = "Feols"
        rec_ols_fe["coefficients"]["names"] = ['"x"']
        for k_c in ("estimate", "std_error", "t", "p", "ci_low", "ci_high"):
            rec_ols_fe["coefficients"][k_c] = rec_ols_fe["coefficients"][k_c][1:]
        rec_ols_fe["vcov"] = {"names": ['"x"'], "matrix": [[1.0]], "type": "hetero", "detail": "HC1"}
        rec_ols_fe["fixed_effects"] = ["unit", "year"]
        rec_ols_fe["inference"] = {"distribution": "t", "df": float(n_ols - 14), "ci_level": 0.95, "small_sample": {"use_correction": True, "adjust_df": True}, "library_config": {"method": "feols", "is_iv": False, "vcov_detail": "HC1", "ssc": {"k_adj": True, "k_fixef": "full", "G_adj": False, "G_df": "min"}}}
        raw_fe = _doc(rec_ols_fe)
        df_fe = pd.DataFrame({"y": y_ols, "x": x_ols_u * 1.5e308, "unit": u_ols, "year": t_ols})
        spec_fe = {"dependent": "y", "explanatory": ["x"], "fixedEffects": ["unit", "year"], "clusterBy": []}
        vid_f, dec_f, sm_f, pr_f, _ = _meta_and_proof(df_fe, "free_ols", spec_fe, raw_fe, _sha(b"r20_fe_1p5e308"))
        with warnings.catch_warnings(record=True) as caught_f:
            warnings.simplefilter("always")
            rep_f = verify_oracle(method="free_ols", frame=dec_f, spec=spec_fe, result_raw=raw_fe, verification_id=vid_f, source_meta=sm_f, sample_proof=pr_f, checks=("row_permutation", "entity_relabel", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_f if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(next(d for d in rep_f["diagnostics"] if d["name"] == "fe_rank")["status"], "matched")
        coef_fx = next(i for i in rep_f["items"] if i["name"] == 'coefficient:"x"')
        self.assertIsNotNone(coef_fx["expected"])
        self.assertTrue(abs(coef_fx["expected"]) > 0.005)

        # True absorbed 1e308 column in free_ols must STILL be rejected as rank_deficient
        df_fe_abs = df_fe.assign(x=(u_ols.astype(float) - 3.5) / 3.5 * 1e308)
        vid_fa, dec_fa, sm_fa, pr_fa, _ = _meta_and_proof(df_fe_abs, "free_ols", spec_fe, raw_fe, _sha(b"r20_fe_abs"))
        with warnings.catch_warnings(record=True) as caught_fa:
            warnings.simplefilter("always")
            rep_fa = verify_oracle(method="free_ols", frame=dec_fa, spec=spec_fe, result_raw=raw_fe, verification_id=vid_fa, source_meta=sm_fa, sample_proof=pr_fa)
        self.assertEqual([str(w.message) for w in caught_fa if issubclass(w.category, RuntimeWarning)], [])
        diag_fa = next(d for d in rep_fa["diagnostics"] if d["name"] == "fe_rank")
        self.assertEqual(diag_fa["status"], "different")
        self.assertEqual(diag_fa["reason"], "rank_deficient")

        # 5) rdd_sharp with covariates at +-1e308
        df_rdd_c = pd.read_csv(FIXTURES / "rdrobust_senate.csv")[["vote", "margin"]].dropna().reset_index(drop=True).iloc[:60].copy()
        df_rdd_c["cov"] = np.where(np.arange(len(df_rdd_c)) % 2 == 0, 1e308, -1e308)
        est_rc, se_rc, nl_rc, nr_rc, rsn_rc = vo._rdd_local_linear(df_rdd_c["margin"].to_numpy(), df_rdd_c["vote"].to_numpy(), df_rdd_c[["cov"]].to_numpy(), 15.0, 1e12)
        self.assertIsNone(rsn_rc)
        self.assertIsNotNone(est_rc)
        self.assertIsNotNone(se_rc)

    def test_tier5_r20_rdd_ik_bandwidth_outer_asymmetric_1p7e308_zero_warnings(self):
        n = 100
        x = np.concatenate([
            np.linspace(-1.5, -1.0, 20),
            np.linspace(-0.5, -0.01, 30),
            np.linspace(0.01, 0.5, 30),
            np.linspace(1.0, 1.5, 20),
        ])
        y_l_out = np.where(np.arange(20) < 17, -1.7e308, 1.7e308)
        y_l_in = np.where(np.arange(30) % 2 == 0, 0.4e308, -0.4e308)
        y_r_in = np.where(np.arange(30) % 2 == 0, 0.4e308, -0.4e308)
        y_r_out = np.where(np.arange(20) < 17, 1.7e308, -1.7e308)
        y = np.concatenate([y_l_out, y_l_in, y_r_in, y_r_out])
        df = pd.DataFrame({"y": y, "x": x})
        spec = {"dependentVar": "y", "runningVar": "x", "cutoff": 0.0}
        raw = _doc({"rowsUsed": n, "bandwidth": {"h": 0.5}, "nEffective": {"left": 15, "right": 15}, "conventional": {"estimate": 0.0}, "robust": {"stdError": 1.0}})
        vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "rdd_sharp", spec, raw, _sha(b"r20_rdd_ik_outer"))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            rep = verify_oracle(method="rdd_sharp", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation",))
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep["executionOutcome"], "completed")

    def test_tier5_r21_rdd_ik_bandwidth_m2_overflow_no_crash(self):
        n = 100
        x = np.concatenate([
            np.linspace(-1.5, -1.0, 20),
            np.linspace(-0.5, -0.01, 30),
            np.linspace(0.01, 0.5, 30),
            np.linspace(1.0, 1.5, 20),
        ])
        cases = (
            (
                "o1_outer_tiny_inner",
                np.concatenate([
                    np.sin(np.arange(20) * 0.7),
                    np.where(np.arange(30) % 2 == 0, 1e-160, -1e-160),
                    np.where(np.arange(30) % 2 == 0, -1e-160, 1e-160),
                    np.cos(np.arange(20) * 0.9),
                ]),
            ),
            (
                "sym_1e308_outer_o1_inner",
                np.concatenate([
                    np.where(np.arange(20) % 2 == 0, 1e308, -1e308),
                    np.where(np.arange(30) % 2 == 0, 1.0, -1.0),
                    np.where(np.arange(30) % 2 == 0, -1.0, 1.0),
                    np.where(np.arange(20) % 2 == 0, -1e308, 1e308),
                ]),
            ),
        )
        for tag, y in cases:
            with self.subTest(tag=tag):
                df = pd.DataFrame({"y": y, "x": x})
                spec = {"dependentVar": "y", "runningVar": "x", "cutoff": 0.0}
                raw = _doc({"rowsUsed": n, "bandwidth": {"h": 0.5}, "nEffective": {"left": 30, "right": 30}, "conventional": {"estimate": 0.0}, "robust": {"stdError": 1.0}})
                vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "rdd_sharp", spec, raw, _sha(f"r21_ik_{tag}".encode()))
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    rep = verify_oracle(method="rdd_sharp", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation",))
                self.assertEqual([str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)], [], tag)
                self.assertEqual(rep["executionOutcome"], "completed", tag)
                ik = next(d for d in rep["diagnostics"] if d["name"] == "rdd_ik_bandwidth")
                self.assertEqual(ik["status"], "not_applicable", ik)
                self.assertEqual(ik["reason"], "ik_pilot_unavailable", ik)

    def test_tier5_r21_scale_ratio_ldexp_zero_and_nonfinite_no_zerodiv(self):
        from killstata_econometrics_engine import verification_oracles as vo

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            self.assertEqual(vo._scale_ratio_ldexp(1.0, 0, 0.0, 1.0), math.inf)
            self.assertEqual(vo._scale_ratio_ldexp(-1.0, 0, 1.0, 0.0), -math.inf)
            self.assertEqual(vo._scale_ratio_ldexp(1.0, 0, 1.0, 1.0, 0.0), math.inf)
            self.assertEqual(vo._scale_ratio_ldexp(math.inf, 0, 2.0 ** -1023, 1e-10), math.inf)
            self.assertTrue(math.isnan(vo._scale_ratio_ldexp(1.0, -2000, 0.0, 1.0)))
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)], [])

    def test_tier5_r21_rdd_boundary_zero_weight_extreme_covariate_excluded(self):
        rng = np.random.default_rng(2103)
        n_side = 19
        x_in = np.concatenate([
            np.linspace(-0.45, -0.02, n_side),
            np.linspace(0.02, 0.45, n_side),
        ])
        x = np.concatenate([[-0.5], x_in, [0.5]])
        y = 1.0 + 2.0 * (x >= 0.0) + 0.4 * x + rng.normal(scale=0.05, size=len(x))
        cov = np.concatenate([[1e308], rng.normal(scale=1e-10, size=len(x_in)), [-1e308]])
        df = pd.DataFrame({"y": y, "x": x, "cov": cov})
        spec = {"dependentVar": "y", "runningVar": "x", "cutoff": 0.0, "covariates": ["cov"]}
        raw = _doc({"rowsUsed": len(df), "bandwidth": {"h": 0.5}, "nEffective": {"left": n_side, "right": n_side}, "conventional": {"estimate": 2.0}, "robust": {"stdError": 0.1}})
        vid, dec, sm_meta, proof, _ = _meta_and_proof(df, "rdd_sharp", spec, raw, _sha(b"r21_rdd_w0"))
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            rep = verify_oracle(method="rdd_sharp", frame=dec, spec=spec, result_raw=raw, verification_id=vid, source_meta=sm_meta, sample_proof=proof, checks=("row_permutation",))
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep["executionOutcome"], "completed")
        items = {i["name"]: i for i in rep["items"]}
        self.assertEqual(items["nEffective_left"]["status"], "matched")
        self.assertEqual(items["nEffective_right"]["status"], "matched")
        self.assertIsNotNone(items["coefficient:conventional"]["expected"])
        self.assertTrue(math.isfinite(items["coefficient:conventional"]["expected"]))
        self.assertEqual(items["row_permutation"]["status"], "matched")

    def test_tier5_r21_free_ols_nonrobust_and_iid_y_1e308_k_ge_2_zero_warnings(self):
        n = 40
        idx = np.arange(n, dtype=float)
        y = np.sin(idx * 1.9) * 1e308
        x1 = np.cos(idx * 0.7)
        x2 = np.sin(idx * 1.3)
        fe = np.repeat(np.arange(8), 5)

        rec_sm = {
            "schema_version": 2, "library": "statsmodels", "library_version": "0.15.0", "model_class": "OLS",
            "spec": "y ~ x1", "dependent": "y", "label": None,
            "coefficients": {"names": ["Intercept", "x1"], "estimate": [0.0, 0.0], "std_error": [1.0, 1.0], "t": [0.0, 0.0], "p": [1.0, 1.0], "ci_low": [-1.0, -1.0], "ci_high": [1.0, 1.0]},
            "vcov": {"names": ["Intercept", "x1"], "matrix": [[1.0, 0.0], [0.0, 1.0]], "type": "nonrobust", "detail": None},
            "nobs": n, "df": {"resid": float(n - 2), "model": 1.0}, "fixed_effects": [], "clusters": {"variables": [], "counts": {}, "note": None},
            "sample": {"nobs": n, "used_rows": n, "mask": None, "mask_note": None, "index": None},
            "r2": 0.1, "r2_within": None, "environment": {"python": "3.12.13"},
            "identity": {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None},
            "analysis_sample": {"count": n, "identity_columns": [], "ordered_hash": None, "set_hash": None, "source_refs": [], "derivation_refs": [], "alignment": "unknown", "reason": "test"},
            "inference": {"distribution": "t", "df": float(n - 2), "ci_level": 0.95, "small_sample": {"use_correction": None, "adjust_df": None}, "library_config": {"cov_type": "nonrobust", "use_t": True}},
            "evidence": {"": {"source": "unknown", "reason": "test"}},
        }
        df_sm = pd.DataFrame({"y": y, "x1": x1})
        spec_sm = {"dependent": "y", "explanatory": ["x1"], "fixedEffects": [], "clusterBy": []}
        raw_sm = _doc(rec_sm)
        vid_sm, dec_sm, sm_sm, pr_sm, _ = _meta_and_proof(df_sm, "free_ols", spec_sm, raw_sm, _sha(b"r21_sm_nr_1e308"))
        with warnings.catch_warnings(record=True) as caught_sm:
            warnings.simplefilter("always")
            rep_sm = verify_oracle(method="free_ols", frame=dec_sm, spec=spec_sm, result_raw=raw_sm, verification_id=vid_sm, source_meta=sm_sm, sample_proof=pr_sm, checks=("row_permutation", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_sm if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_sm["executionOutcome"], "completed")
        for cname in ("row_permutation", "irrelevant_column"):
            inv = next(i for i in rep_sm["items"] if i["name"] == cname)
            self.assertEqual(inv["status"], "unknown", inv)
            self.assertEqual(inv["reason"], "reference_test_statistics_unavailable", inv)

        rec_pf = json.loads(raw_sm)
        rec_pf["library"] = "pyfixest"
        rec_pf["library_version"] = "0.60.0"
        rec_pf["model_class"] = "Feols"
        rec_pf["coefficients"]["names"] = ['"x1"', '"x2"']
        rec_pf["vcov"] = {"names": ['"x1"', '"x2"'], "matrix": [[1.0, 0.0], [0.0, 1.0]], "type": "iid", "detail": "iid"}
        rec_pf["fixed_effects"] = ["fe"]
        rec_pf["inference"] = {"distribution": "t", "df": float(n - 10), "ci_level": 0.95, "small_sample": {"use_correction": True, "adjust_df": True}, "library_config": {"method": "feols", "is_iv": False, "vcov_detail": "iid", "ssc": {"k_adj": True, "k_fixef": "full", "G_adj": False, "G_df": "min"}}}
        raw_pf = _doc(rec_pf)
        df_pf = pd.DataFrame({"y": y, "x1": x1, "x2": x2, "fe": fe})
        spec_pf = {"dependent": "y", "explanatory": ["x1", "x2"], "fixedEffects": ["fe"], "clusterBy": []}
        vid_pf, dec_pf, sm_pf, pr_pf, _ = _meta_and_proof(df_pf, "free_ols", spec_pf, raw_pf, _sha(b"r21_pf_iid_1e308"))
        with warnings.catch_warnings(record=True) as caught_pf:
            warnings.simplefilter("always")
            rep_pf = verify_oracle(method="free_ols", frame=dec_pf, spec=spec_pf, result_raw=raw_pf, verification_id=vid_pf, source_meta=sm_pf, sample_proof=pr_pf, checks=("row_permutation", "entity_relabel", "irrelevant_column"))
        self.assertEqual([str(w.message) for w in caught_pf if issubclass(w.category, RuntimeWarning)], [])
        self.assertEqual(rep_pf["executionOutcome"], "completed")
        for cname in ("row_permutation", "entity_relabel", "irrelevant_column"):
            inv = next(i for i in rep_pf["items"] if i["name"] == cname)
            self.assertEqual(inv["status"], "unknown", inv)
            self.assertEqual(inv["reason"], "reference_test_statistics_unavailable", inv)

    def test_tier5_r22_rdd_saturated_df_resid_zero_covariates_zero_warnings(self):
        from unittest.mock import patch

        from killstata_econometrics_engine import verification_oracles as vo

        rng = np.random.default_rng(2201)

        # Case 1: Saturated at h_obs=0.5 with n_l=5, n_r=5 and 6 covariates (len(xs) == 10 == x_w.shape[1], df_resid == 0)
        x_sat = np.array([-0.22, -0.18, -0.14, -0.09, -0.04, 0.04, 0.09, 0.14, 0.18, 0.22])
        cov_sat = rng.normal(size=(len(x_sat), 6))
        y_sat = 1.0 + 2.5 * (x_sat >= 0.0) + 0.3 * x_sat + cov_sat @ np.array([0.5, -0.4, 0.3, -0.2, 0.6, -0.1])
        cov_names = [f"c{i}" for i in range(6)]
        df_sat = pd.DataFrame({"y": y_sat, "x": x_sat, **{name: cov_sat[:, i] for i, name in enumerate(cov_names)}})
        spec_sat = {"dependentVar": "y", "runningVar": "x", "cutoff": 0.0, "covariates": cov_names}

        with warnings.catch_warnings(record=True) as caught_direct:
            warnings.simplefilter("always")
            est_d, se_d, nl_d, nr_d, rsn_d = vo._rdd_local_linear(x_sat, y_sat, cov_sat, 0.5, 1e12)
        self.assertEqual([str(w.message) for w in caught_direct if issubclass(w.category, RuntimeWarning)], [])
        self.assertIsNone(rsn_d)
        self.assertEqual((nl_d, nr_d), (5, 5))
        self.assertIsNotNone(est_d)
        self.assertTrue(math.isfinite(est_d))
        self.assertAlmostEqual(est_d, 2.5, places=6)
        self.assertEqual(se_d, 0.0)

        # Verify at h_obs=0.5 (df_resid=0) AND at 0.5*h_obs=0.25 (df_resid=4 at h_obs, df_resid=0 at 0.5*h_obs)
        x_half_sat = np.array([-0.45, -0.38, -0.22, -0.18, -0.13, -0.08, -0.03, 0.04, 0.09, 0.14, 0.19, 0.23, 0.36, 0.44])
        cov_half_sat = rng.normal(size=(len(x_half_sat), 6))
        y_half_sat = 1.2 + 1.8 * (x_half_sat >= 0.0) + 0.4 * x_half_sat + cov_half_sat @ np.array([0.4, -0.3, 0.2, -0.5, 0.1, 0.3]) + rng.normal(scale=0.05, size=len(x_half_sat))
        df_half_sat = pd.DataFrame({"y": y_half_sat, "x": x_half_sat, **{name: cov_half_sat[:, i] for i, name in enumerate(cov_names)}})
        # Extend df_sat with outer points outside [-0.5, 0.5] so 1.5*h_obs=0.75 also has support
        x_outer = np.array([-0.70, -0.60, 0.60, 0.70])
        cov_outer = rng.normal(size=(4, 6))
        y_outer = 1.0 + 2.5 * (x_outer >= 0.0) + 0.3 * x_outer + cov_outer @ np.array([0.5, -0.4, 0.3, -0.2, 0.6, -0.1])
        df_sat_full = pd.concat([
            pd.DataFrame({"y": y_outer, "x": x_outer, **{name: cov_outer[:, i] for i, name in enumerate(cov_names)}}),
            df_sat,
        ], ignore_index=True)

        for tag, df_case, n_side_expected in (("h_obs_saturated", df_sat_full, 5), ("half_h_obs_saturated", df_half_sat, 7)):
            with self.subTest(tag=tag):
                raw_case = _doc({
                    "rowsUsed": len(df_case),
                    "bandwidth": {"h": 0.5},
                    "nEffective": {"left": n_side_expected, "right": n_side_expected},
                    "conventional": {"estimate": 2.0},
                    "robust": {"stdError": 0.1},
                })
                vid, dec, sm_meta, proof, _ = _meta_and_proof(df_case, "rdd_sharp", spec_sat, raw_case, _sha(f"r22_{tag}".encode()))
                with warnings.catch_warnings(record=True) as caught_case:
                    warnings.simplefilter("always")
                    rep_case = verify_oracle(
                        method="rdd_sharp",
                        frame=dec,
                        spec=spec_sat,
                        result_raw=raw_case,
                        verification_id=vid,
                        source_meta=sm_meta,
                        sample_proof=proof,
                        checks=("row_permutation",),
                    )
                self.assertEqual([str(w.message) for w in caught_case if issubclass(w.category, RuntimeWarning)], [], tag)
                self.assertEqual(rep_case["executionOutcome"], "completed", tag)
                items_case = {i["name"]: i for i in rep_case["items"]}
                self.assertEqual(items_case["nEffective_left"]["status"], "matched", tag)
                self.assertEqual(items_case["nEffective_right"]["status"], "matched", tag)
                self.assertIsNotNone(items_case["coefficient:conventional"]["expected"], tag)
                self.assertTrue(math.isfinite(items_case["coefficient:conventional"]["expected"]), tag)
                self.assertEqual(items_case["row_permutation"]["status"], "matched", tag)
                bw_sens = next(d for d in rep_case["diagnostics"] if d["name"] == "rdd_bandwidth_sensitivity")
                self.assertEqual(bw_sens["status"], "matched", (tag, bw_sens))
                self.assertTrue(bw_sens["applicable"], (tag, bw_sens))
                self.assertIsNotNone(bw_sens["statistic"], (tag, bw_sens))
                self.assertTrue(math.isfinite(bw_sens["statistic"]), (tag, bw_sens))

        # Non-masking 1: rank-deficient & ill-conditioned saturated designs still rejected
        cov_rank = cov_sat.copy()
        cov_rank[:, 5] = cov_rank[:, 0]
        self.assertEqual(vo._rdd_local_linear(x_sat, y_sat, cov_rank, 0.5, 1e12), (None, None, 5, 5, "rank_deficient"))
        cov_ill = cov_sat.copy()
        cov_ill[:, 5] = cov_ill[:, 0] + 1e-12 * rng.normal(size=len(x_sat))
        self.assertEqual(vo._rdd_local_linear(x_sat, y_sat, cov_ill, 0.5, 1e12), (None, None, 5, 5, "ill_conditioned"))

        # Non-masking 2: genuine nEffective / row_permutation tamper still yields "different"
        raw_bad_n = _doc({
            "rowsUsed": len(df_sat_full),
            "bandwidth": {"h": 0.5},
            "nEffective": {"left": 99, "right": 5},
            "conventional": {"estimate": 2.0},
            "robust": {"stdError": 0.1},
        })
        vid_bn, dec_bn, sm_bn, pr_bn, _ = _meta_and_proof(df_sat_full, "rdd_sharp", spec_sat, raw_bad_n, _sha(b"r22_bad_n"))
        rep_bn = verify_oracle(method="rdd_sharp", frame=dec_bn, spec=spec_sat, result_raw=raw_bad_n, verification_id=vid_bn, source_meta=sm_bn, sample_proof=pr_bn, checks=("row_permutation",))
        self.assertEqual(next(i for i in rep_bn["items"] if i["name"] == "nEffective_left")["status"], "different")

        real_rdd_ll = vo._rdd_local_linear
        ll_calls = {"n": 0}

        def _tamper_ll(*args, **kwargs):
            out = real_rdd_ll(*args, **kwargs)
            ll_calls["n"] += 1
            if ll_calls["n"] == 4 and out[0] is not None:
                return (out[0] + 5.0, out[1], out[2], out[3], out[4])
            return out

        raw_ok_sat = _doc({
            "rowsUsed": len(df_sat_full),
            "bandwidth": {"h": 0.5},
            "nEffective": {"left": 5, "right": 5},
            "conventional": {"estimate": 2.0},
            "robust": {"stdError": 0.1},
        })
        vid_t, dec_t, sm_t, pr_t, _ = _meta_and_proof(df_sat_full, "rdd_sharp", spec_sat, raw_ok_sat, _sha(b"r22_tamper_ll"))
        with patch.object(vo, "_rdd_local_linear", side_effect=_tamper_ll):
            rep_t = verify_oracle(method="rdd_sharp", frame=dec_t, spec=spec_sat, result_raw=raw_ok_sat, verification_id=vid_t, source_meta=sm_t, sample_proof=pr_t, checks=("row_permutation",))
        self.assertEqual(next(i for i in rep_t["items"] if i["name"] == "row_permutation")["status"], "different")

    def test_free_ols_listwise_dropna_matches_valid_subset_and_rejects_tampered_nobs(self):
        rng = np.random.default_rng(101)
        n_total = 42
        x = rng.normal(size=n_total)
        y = 1.5 + 2.2 * x + rng.normal(scale=0.1, size=n_total)
        ident = make_read_identity("a" * 64, {"format": "csv"}, range(1, n_total + 1))
        df_raw = pd.DataFrame({
            "y": y,
            "x": x,
            "firm": [f"f{i % 7}" for i in range(n_total)],
            "row_id": pd.Series(ident["row_ids"], dtype="string"),
        })
        df_raw.loc[3, "x"] = np.nan
        df_raw.loc[11, "y"] = np.nan
        df_clean = df_raw.dropna(subset=["y", "x", "firm"]).reset_index(drop=True)
        fit = fit_statsmodels_ols("y ~ x", df_clean, components=[("row_id", "tbl", ident["namespace"])])
        with tempfile.TemporaryDirectory() as tmp:
            out_p = Path(tmp) / "free_ols_nan.json"
            rec = save_result(fit, out_p, data=df_clean, csv_table=False)
            raw = _doc(rec)
            spec = {"dependentVar": "y", "explanatory": ["x"], "fixedEffects": [], "clusterBy": []}
            vid, dec_raw, sm_meta, proof, _ = _meta_and_proof(df_raw, "free_ols", spec, raw, _sha(b"free_ols_nan"))
            rep = verify_oracle(
                method="free_ols",
                frame=dec_raw,
                spec=spec,
                result_raw=raw,
                verification_id=vid,
                source_meta=sm_meta,
                sample_proof=proof,
            )
            self.assertEqual(rep["executionOutcome"], "completed")
            self.assertEqual(next(i for i in rep["items"] if i["name"] == "coefficient:x")["status"], "matched")
            self.assertFalse(any(i["status"] in ("different", "unknown") for i in rep["items"]))

            rec_tampered = json.loads(raw.decode("utf-8"))
            new_n = int(rec_tampered["nobs"]) - 1
            rec_tampered["nobs"] = new_n
            if isinstance(rec_tampered.get("sample"), dict):
                rec_tampered["sample"]["nobs"] = new_n
            if isinstance(rec_tampered.get("analysis_sample"), dict):
                rec_tampered["analysis_sample"]["count"] = new_n
            raw_bad = _doc(rec_tampered)
            vid_b, dec_b, sm_b, pr_b, _ = _meta_and_proof(df_raw, "free_ols", spec, raw_bad, _sha(b"free_ols_nan_bad"))
            with self.assertRaises(EngineError) as ctx_bad:
                verify_oracle(
                    method="free_ols",
                    frame=dec_b,
                    spec=spec,
                    result_raw=raw_bad,
                    verification_id=vid_b,
                    source_meta=sm_b,
                    sample_proof=pr_b,
                )
            self.assertEqual(ctx_bad.exception.field, "sample.count_or_roles")

    def test_did2s_schema_v2_adapter_with_nan_and_neg_inf_matches_and_catches_tampering(self):
        import pyfixest as pf

        rng = np.random.default_rng(202)
        rows = []
        for firm in range(1, 16):
            cohort = 2015 if firm <= 5 else (2017 if firm <= 10 else 0)
            for yr in range(2012, 2020):
                treat = 1 if (cohort > 0 and yr >= cohort) else 0
                rel = float(yr - cohort) if cohort > 0 else float("-inf")
                x_ctrl = float(rng.normal())
                eff = (1.1 + 0.2 * (yr - cohort)) if treat else 0.0
                y = 0.25 * firm + 0.15 * (yr - 2012) + 0.4 * x_ctrl + eff + float(rng.normal(scale=0.1))
                rows.append({"firm_id": firm, "year": yr, "treat": treat, "rel_year": rel, "x_ctrl": x_ctrl, "y": y})
        df_raw = pd.DataFrame(rows)
        df_raw.loc[7, "x_ctrl"] = np.nan
        df_clean = df_raw.dropna(subset=["y", "x_ctrl", "treat", "firm_id", "year", "rel_year"]).reset_index(drop=True)
        model = pf.did2s(
            df_clean,
            yname="y",
            first_stage="~ x_ctrl | firm_id + year",
            second_stage="~ i(rel_year, ref=-1.0)",
            treatment="treat",
            cluster="firm_id",
        )
        with tempfile.TemporaryDirectory() as tmp:
            out_p = Path(tmp) / "did2s_v2.json"
            rec = save_result(model, out_p, data=df_clean, csv_table=False)
            raw = _doc(rec)
            spec = {
                "dependentVar": "y",
                "treatmentVar": "treat",
                "entityVar": "firm_id",
                "timeVar": "year",
                "relativeTimeVar": "rel_year",
                "clusterVar": "firm_id",
                "referencePeriod": -1.0,
                "covariates": ["x_ctrl"],
            }
            vid, _, sm_meta, proof, _ = _meta_and_proof(df_raw, "did2s", spec, raw, _sha(b"did2s_v2_ok"))
            rep = verify_oracle(
                method="did2s",
                frame=df_raw,
                spec=spec,
                result_raw=raw,
                verification_id=vid,
                source_meta=sm_meta,
                sample_proof=proof,
            )
            self.assertEqual(rep["executionOutcome"], "completed")
            coef_items = [i for i in rep["items"] if i["scope"] == "coefficient"]
            finite_coefs = [i for i in coef_items if "-inf" not in i["name"]]
            self.assertGreater(len(finite_coefs), 0)
            self.assertTrue(all(i["status"] == "matched" for i in finite_coefs), finite_coefs)
            self.assertFalse(any(i["status"] in ("different", "unknown") for i in rep["items"]))

            # Tampered nobs must yield physical_count == "different"
            rec_bad_n = json.loads(raw.decode("utf-8"))
            new_n = int(rec_bad_n["nobs"]) - 2
            rec_bad_n["nobs"] = new_n
            if isinstance(rec_bad_n.get("sample"), dict):
                rec_bad_n["sample"]["nobs"] = new_n
            if isinstance(rec_bad_n.get("analysis_sample"), dict):
                rec_bad_n["analysis_sample"]["count"] = new_n
            raw_bad_n = _doc(rec_bad_n)
            vid_n, _, sm_n, pr_n, _ = _meta_and_proof(df_raw, "did2s", spec, raw_bad_n, _sha(b"did2s_v2_bad_n"))
            rep_bad_n = verify_oracle(
                method="did2s",
                frame=df_raw,
                spec=spec,
                result_raw=raw_bad_n,
                verification_id=vid_n,
                source_meta=sm_n,
                sample_proof=pr_n,
            )
            self.assertEqual(next(i for i in rep_bad_n["items"] if i["name"] == "physical_count")["status"], "different")

            # Tampered finite tau estimate must yield "different"
            rec_bad_c = json.loads(raw.decode("utf-8"))
            for idx, term in enumerate(rec_bad_c["coefficients"]["names"]):
                if "inf" not in str(term).lower():
                    rec_bad_c["coefficients"]["estimate"][idx] = float(rec_bad_c["coefficients"]["estimate"][idx]) + 0.5
                    break
            raw_bad_c = _doc(rec_bad_c)
            vid_c, _, sm_c, pr_c, _ = _meta_and_proof(df_raw, "did2s", spec, raw_bad_c, _sha(b"did2s_v2_bad_c"))
            rep_bad_c = verify_oracle(
                method="did2s",
                frame=df_raw,
                spec=spec,
                result_raw=raw_bad_c,
                verification_id=vid_c,
                source_meta=sm_c,
                sample_proof=pr_c,
            )
            self.assertTrue(any(i["scope"] == "coefficient" and i["status"] == "different" for i in rep_bad_c["items"]))


if __name__ == "__main__":
    unittest.main()
