"""M3 free-mode credibility, save_structured_result, rdrobust, smoke_check, Oracle v2, and AST/L2/L3/MC tests."""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
from typing import Any
import unittest

from killstata_econometrics_engine import research
from killstata_econometrics_engine.credibility_checks import (
    assess_l2,
    assess_l3,
    audit_scripts,
    run_l3_mc,
)
from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.result_schema import read_result_document
from killstata_econometrics_engine.validation import MIN_REPS, check_validation, recovery_check, smoke_check
from killstata_econometrics_engine.verification_oracles import verify_oracle


def _base_v2_doc() -> dict:
    return {
        "schema_version": 2,
        "library": "synthetic",
        "library_version": "1.0",
        "model_class": "SyntheticOLS",
        "spec": "y ~ x",
        "dependent": "y",
        "label": "baseline",
        "coefficients": {
            "names": ["x"],
            "estimate": [2.0],
            "std_error": [0.2],
            "t": [10.0],
            "p": [0.001],
            "ci_low": [1.6],
            "ci_high": [2.4],
        },
        "vcov": {"names": ["x"], "matrix": [[0.04]], "type": "HC1", "detail": None},
        "nobs": 50,
        "df": {"k": 1, "resid": 48.0},
        "fixed_effects": [],
        "clusters": {"variables": [], "counts": {}, "note": "not clustered"},
        "sample": {"nobs": 50, "used_rows": 50, "mask": [True] * 50, "mask_note": None, "index": None},
        "r2": 0.85,
        "r2_within": None,
        "environment": {"python": "3.12", "numpy": None, "pandas": None, "scipy": None},
        "identity": {"run_id": None, "spec_id": None, "spec_revision": None, "inputs": [], "code_sha256": None},
        "analysis_sample": {
            "count": 50,
            "identity_columns": [],
            "ordered_hash": None,
            "set_hash": None,
            "source_refs": [],
            "derivation_refs": [],
            "alignment": "unknown",
            "reason": "no row binding",
        },
        "inference": {"distribution": "t", "df": 48.0, "ci_level": 0.95, "small_sample": None, "library_config": None},
        "evidence": {"": {"source": "caller_declared", "reason": "test"}},
    }


class M3ResultSchemaTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "res.json"

    def _read(self, doc: dict) -> dict:
        self.path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        return read_result_document(self.path)

    def test_optional_v2_fields_accepted_and_invalid_rejected(self) -> None:
        doc = _base_v2_doc()
        doc.update({
            "structured": True,
            "method": "CustomGMM",
            "estimand": "ATT",
            "converged": True,
            "extra": {"dependent": "y", "smoke_check": {"kind": "smoke", "passed": True}},
        })
        loaded = self._read(doc)
        self.assertEqual(loaded.data["estimand"], "ATT")
        self.assertTrue(loaded.data["converged"])

        for bad_patch in [
            {"structured": "true"},
            {"converged": 1},
            {"method": 123},
            {"estimand": ["ATT"]},
            {"extra": "not_a_dict"},
            {"provenance_verified": True},
            {"unknown_top_field": 1},
        ]:
            bad = _base_v2_doc()
            bad.update(bad_patch)
            with self.assertRaises(EngineError):
                self._read(bad)


class M3SaveStructuredAndExtractorsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_lazy_imports_clean(self) -> None:
        code = (
            "import sys; import killstata_econometrics_engine; "
            "from killstata_econometrics_engine import research; "
            "assert hasattr(research, 'save_structured_result'); "
            "assert hasattr(research, 'smoke_check'); "
            "assert 'numpy' not in sys.modules and 'pandas' not in sys.modules"
        )
        proc = subprocess.run([sys.executable, "-P", "-c", code], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)

    def test_save_structured_result_valid_variants_and_forged_strip(self) -> None:
        out1 = self.root / "s1.json"
        doc1 = research.save_structured_result(
            out1,
            terms=["treat"],
            estimates=[1.25],
            std_errors=[0.25],
            ci_lower=[0.76],
            ci_upper=[1.74],
            p_values=[0.0001],
            t_stats=[5.0],
            nobs=100,
            sample_mask=[True] * 100,
            converged=True,
            library="custom_pkg",
            library_version="0.1.0",
            method="CustomATT",
            estimand="ATT",
            extra={
                "dependent": "outcome_y",
                "label": "main_model",
                "credibilityTier": "L1",
                "verification": "verified",
                "oracleId": "fake",
                "provenance_verified": True,
                "smoke_check": {"kind": "smoke", "truth": 1.0, "estimate": 1.02, "passed": True},
            },
        )
        self.assertEqual(doc1["schema_version"], 2)
        self.assertEqual(doc1["dependent"], "outcome_y")
        self.assertEqual(doc1["label"], "main_model")
        self.assertEqual(doc1["evidence"][""]["source"], "caller_declared")
        self.assertNotIn("credibilityTier", doc1["extra"])
        self.assertNotIn("verification", doc1["extra"])
        self.assertNotIn("oracleId", doc1["extra"])
        self.assertNotIn("provenance_verified", doc1["extra"])
        self.assertTrue((self.root / "s1.csv").exists())

        out2 = self.root / "s2.json"
        doc2 = research.save_structured_result(
            out2,
            terms=["x"],
            estimates=[0.5],
            ci_low=[0.2],
            ci_high=[0.8],
            nobs=20,
            library="custom_pkg",
            method="CustomBootstrap",
            csv_table=False,
        )
        self.assertEqual(doc2["coefficients"]["ci_low"], [0.2])
        self.assertFalse((self.root / "s2.csv").exists())

    def test_save_structured_result_rejects_invalid_inputs(self) -> None:
        out = self.root / "bad.json"
        cases = [
            dict(terms=["x"], estimates=[1.0], ci_lower=[0.5], ci_low=[0.5], ci_upper=[1.5], nobs=10, library="a", method="m"),
            dict(terms=["x"], estimates=[1.0], ci_lower=[0.5], nobs=10, library="a", method="m"),
            dict(terms=["x"], estimates=[math.nan], std_errors=[0.1], nobs=10, library="a", method="m"),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.0], nobs=10, library="a", method="m"),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], p_values=[1.2], nobs=10, library="a", method="m"),
            dict(terms=["x"], estimates=[1.0], ci_lower=[1.5], ci_upper=[2.0], nobs=10, library="a", method="m"),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], nobs=0, library="a", method="m"),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], nobs=10, sample_mask=[True] * 9, library="a", method="m"),
            dict(terms=["x"], estimates=[1.0], std_errors=[0.1], nobs=10, converged=False, library="a", method="m"),
        ]
        for kwargs in cases:
            with self.assertRaises(EngineError, msg=f"Should reject {kwargs}"):
                research.save_structured_result(out, **kwargs)

    def test_rdrobust_and_linearmodels_iv_extractors(self) -> None:
        import numpy as np
        import pandas as pd
        from linearmodels.iv import IV2SLS
        import rdrobust

        rng = np.random.default_rng(42)
        x = rng.uniform(-1, 1, 200)
        y = 1.5 * (x >= 0) + 0.5 * x + rng.normal(0, 0.2, 200)
        rd_res = rdrobust.rdrobust(y, x)
        rd_out = self.root / "rd.json"
        rd_doc = research.save_result(rd_res, rd_out)
        self.assertEqual(rd_doc["schema_version"], 2)
        self.assertIsNone(rd_doc["dependent"])
        self.assertEqual(rd_doc["coefficients"]["names"], ["Conventional", "Bias-Corrected", "Robust"])
        self.assertGreater(rd_doc["nobs"], 0)

        z = rng.normal(0, 1, 120)
        d = 0.8 * z + rng.normal(0, 0.5, 120)
        y_iv = 1.0 + 2.0 * d + rng.normal(0, 0.3, 120)
        df = pd.DataFrame({"y": y_iv, "d": d, "z": z})
        iv_res = IV2SLS.from_formula("y ~ 1 + [d ~ z]", data=df).fit()
        iv_doc = research.save_result(iv_res, self.root / "iv.json")
        self.assertEqual(iv_doc["dependent"], "y")


class M3ValidationAndOracleTests(unittest.TestCase):
    def test_smoke_check_and_min_reps_preserved(self) -> None:
        self.assertEqual(MIN_REPS, 50)
        with self.assertRaises(EngineError):
            recovery_check(lambda _: 1.0, lambda rng: rng.normal(0, 1, 10), truth=1.0, tol=0.5, reps=49)

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        smoke_path = Path(tmp.name) / "smoke.json"
        doc = smoke_check(lambda data: float(data.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, path=smoke_path, name="test_smoke")
        self.assertEqual(doc["kind"], "smoke")
        self.assertTrue(doc["passed"])
        self.assertEqual(check_validation(doc), [])

        bad_sign = dict(doc, estimate=-2.0)
        self.assertTrue(check_validation(bad_sign))
        bad_mag = dict(doc, estimate=200.0)
        self.assertTrue(check_validation(bad_mag))

    def test_oracle_v2_iv_and_did_static(self) -> None:
        import numpy as np
        import pandas as pd
        from linearmodels.iv import IV2SLS
        import statsmodels.formula.api as smf

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)

        rng = np.random.default_rng(7)
        n = 150
        z = rng.normal(0, 1, n)
        c = rng.normal(0, 1, n)
        u = rng.normal(0, 0.4, n)
        d = 0.9 * z + 0.5 * c + 0.5 * u + rng.normal(0, 0.3, n)
        y = 1.0 + 2.5 * d - 0.7 * c + u
        iv_csv = root / "iv.csv"
        iv_df = pd.DataFrame({"y": y, "d": d, "z": z, "c": c})
        iv_df.to_csv(iv_csv, index=False)
        iv_res = IV2SLS.from_formula("y ~ 1 + c + [d ~ z]", data=pd.read_csv(iv_csv)).fit(cov_type="robust")
        iv_json = research.save_result(iv_res, root / "iv_result.json")
        s_meta = {
            "workspaceId": "11111111-1111-4111-8111-111111111111",
            "threadId": "11111111-1111-4111-8111-111111111111",
            "runId": "11111111-1111-4111-8111-111111111111",
            "specId": "1" * 16,
            "inputSHA256": "a" * 64,
            "resultSHA256": "b" * 64,
            "specSHA256": "c" * 64,
        }
        oracle_iv = verify_oracle(
            method="iv_2sls",
            frame=iv_df,
            spec={
                "dependentVar": "y",
                "treatmentVar": "d",
                "covariates": ["c"],
                "instrumentVars": ["z"],
                "covariance": "robust",
            },
            result_raw=json.dumps(iv_json).encode("utf-8"),
            verification_id="11111111-1111-4111-8111-111111111111",
            source_meta=s_meta,
            sample_proof={"physicalCount": n, "statisticalNobs": n, "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64},
        )
        self.assertEqual(oracle_iv["executionOutcome"], "completed")
        self.assertTrue(
            all(
                i["status"] == "matched"
                for i in oracle_iv["items"]
                if i["scope"] == "coefficient" or i["name"] == "physical_count"
            )
        )
        fs_dist = next(i for i in oracle_iv["items"] if i["name"] == "first_stage_dist")
        self.assertEqual(fs_dist["status"], "not_applicable")
        bad_iv = json.loads(json.dumps(iv_json))
        bad_iv["coefficients"]["estimate"][0] += 0.5
        oracle_iv_bad = verify_oracle(
            method="iv_2sls",
            frame=iv_df,
            spec={
                "dependentVar": "y",
                "treatmentVar": "d",
                "covariates": ["c"],
                "instrumentVars": ["z"],
                "covariance": "robust",
            },
            result_raw=json.dumps(bad_iv).encode("utf-8"),
            verification_id="11111111-1111-4111-8111-111111111111",
            source_meta=s_meta,
            sample_proof={"physicalCount": n, "statisticalNobs": n, "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64},
        )
        self.assertTrue(any(i["scope"] == "coefficient" and i["status"] == "different" for i in oracle_iv_bad["items"]))

        treat = np.array([0] * 40 + [1] * 40)
        post = np.tile(np.array([0, 1]), 40)
        y_did = 1.0 + 0.5 * treat + 0.3 * post + 1.8 * (treat * post) + rng.normal(0, 0.2, 80)
        did_csv = root / "did.csv"
        df_did = pd.DataFrame({"y": y_did, "treat": treat, "post": post})
        df_did.to_csv(did_csv, index=False)
        did_res = smf.ols("y ~ treat * post", data=df_did).fit(cov_type="HC1")
        did_json = research.save_result(did_res, root / "did_result.json")
        oracle_did = verify_oracle(
            method="did_static",
            frame=df_did,
            spec={
                "dependentVar": "y",
                "groupVar": "treat",
                "postVar": "post",
                "covariates": [],
                "covariance": "HC1",
            },
            result_raw=json.dumps(did_json).encode("utf-8"),
            verification_id="11111111-1111-4111-8111-111111111111",
            source_meta=s_meta,
            sample_proof={"physicalCount": 80, "statisticalNobs": 80, "orderedHash": "d" * 64, "setHash": "e" * 64, "matrixHash": "f" * 64},
        )
        self.assertEqual(oracle_did["executionOutcome"], "completed")
        self.assertTrue(all(i["status"] == "matched" for i in oracle_did["items"] if i["scope"] in ("identity", "coefficient")))


class M3CredibilityChecksTests(unittest.TestCase):
    def setUp(self) -> None:
        self._orig_cwd = os.getcwd()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        os.chdir(self.root)
        self.addCleanup(os.chdir, self._orig_cwd)

    def test_ast_audit_blocks_global_warnings_and_hardcoded_literals(self) -> None:
        clean = self.root / "clean.py"
        clean.write_text(
            "import warnings\n"
            "with warnings.catch_warnings():\n"
            "    warnings.simplefilter('ignore')\n"
            "    est = 2.0 + 0.5\n",
            encoding="utf-8",
        )
        self.assertTrue(audit_scripts([clean])["ok"])

        bad_warn = self.root / "bad_warn.py"
        bad_warn.write_text("import warnings\nwarnings.filterwarnings('ignore')\n", encoding="utf-8")
        res_w = audit_scripts([bad_warn])
        self.assertFalse(res_w["ok"])
        self.assertEqual(res_w["violations"][0]["code"], "GLOBAL_WARNINGS_IGNORE")

        bad_env = self.root / "bad_env.py"
        bad_env.write_text("import os\nos.environ['PYTHONWARNINGS'] = 'ignore'\n", encoding="utf-8")
        res_e = audit_scripts([bad_env])
        self.assertFalse(res_e["ok"])

        bad_lit = self.root / "bad_lit.py"
        bad_lit.write_text(
            "from killstata_econometrics_engine.research import save_structured_result\n"
            "save_structured_result('out.json', terms=['x'], estimates=[1.23], std_errors=[0.1], nobs=10, library='x', method='m')\n",
            encoding="utf-8",
        )
        res_l = audit_scripts([bad_lit])
        self.assertFalse(res_l["ok"])
        self.assertEqual(res_l["violations"][0]["code"], "HARDCODED_LITERAL_RESULT")

    def test_ast_audit_blocks_challenger_bypasses_with_zero_false_positives(self) -> None:
        bypass_cases = [
            ("warn_from_environ.py", "from os import environ\nenviron['PYTHONWARNINGS'] = 'ignore'\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_from_environ_alias.py", "from os import environ as env\nenv.update(PYTHONWARNINGS='ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_from_putenv.py", "from os import putenv\nputenv('PYTHONWARNINGS', 'ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_from_putenv_alias.py", "from os import putenv as pe\npe('PYTHONWARNINGS', 'ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            (
                "lit_from_json_dumps.py",
                "from json import dumps\nopen('o.json', 'w').write(dumps({'schema_version': 2, 'coefficients': {'names': ['x'], 'estimate': [0.5]}}))\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_kwargs_inline.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', **{'terms': ['x'], 'estimates': [0.421], 'std_errors': [0.1], 'nobs': 10, 'library': 'a', 'method': 'm'})\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_kwargs_bound_partial.py",
                "import pandas as pd\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1, 2]})\n"
                "kw = {'terms': ['x'], 'estimates': [0.421], 'std_errors': [0.1], 'nobs': len(df), 'library': 'a', 'method': 'm'}\n"
                "save_structured_result('o.json', **kw)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_np_array.py",
                "import numpy as np\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=np.array([0.421]), std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_listcomp.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "b = [v for v in [0.421]]\n"
                "save_structured_result('o.json', terms=['x'], estimates=b, std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_listcomp_range.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=[0.421 for _ in range(1)], std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_dict_subscript.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "d = {'b': [0.421]}\n"
                "save_structured_result('o.json', terms=['x'], estimates=d['b'], std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            # Tier 5 Challenger adversarial bypass probes
            ("warn_pos_3arg_empty_warning.py", "import warnings\nwarnings.filterwarnings('ignore', '', Warning)\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_kw_dotstar.py", "import warnings\nwarnings.filterwarnings('ignore', message='.*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_kw_dotplus.py", "import warnings\nwarnings.filterwarnings('ignore', message='.+')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_kw_anchored_dotstar.py", "import warnings\nwarnings.filterwarnings('ignore', message='^.*$')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_pos_3arg_dotstar_userwarn.py", "import warnings\nwarnings.filterwarnings('ignore', '.*', UserWarning)\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_cat_warning_only.py", "import warnings\nwarnings.filterwarnings('ignore', category=Warning)\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_cat_exception_only.py", "import warnings\nwarnings.filterwarnings('ignore', category=Exception)\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_lineno_zero.py", "import warnings\nwarnings.filterwarnings('ignore', lineno=0)\n", "GLOBAL_WARNINGS_IGNORE"),
            (
                "lit_raw_open_write.py",
                "open('result.json', 'w').write('{\"schema_version\": 2, \"coefficients\": {\"names\": [\"x\"], \"estimate\": [1.23]}}')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_path_write_text.py",
                "from pathlib import Path\n"
                "Path('result.json').write_text('{\"schema_version\": 2, \"coefficients\": {\"names\": [\"x\"], \"estimate\": [1.23]}}', encoding='utf-8')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_np_zeros_add.py",
                "import numpy as np\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=np.zeros(1) + 1.23, std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_np_ones_mul.py",
                "import numpy as np\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=np.ones(1) * 1.23, std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_np_full.py",
                "import numpy as np\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=np.full(1, 1.23), std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_map_float_str.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=list(map(float, ['1.23'])), std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_listcomp_float_str.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(v) for v in ['1.23']], std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_genexp_float_str.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=list(float(v) for v in ['1.23']), std_errors=[0.1], nobs=10, library='a', method='m')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_check_inline.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra={'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}})\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_check_mutated_dict.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "sm = {}\n"
                "sm['truth'] = 1.0\n"
                "sm['estimate'] = float('1.0')\n"
                "sm['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra={'smoke_check': sm})\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_file_write_text.py",
                "from pathlib import Path\n"
                "Path('smoke.json').write_text('{\"schema\": \"validation\", \"version\": 1, \"kind\": \"smoke\", \"truth\": 1.0, \"estimate\": 1.0, \"passed\": true}', encoding='utf-8')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            # Tier 5 Round 2 adversarial bypass probes
            ("warn_alt_msg_warning.py", "import warnings\nwarnings.filterwarnings('ignore', message='aa|.*', category=Warning)\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_inline_comment_dotstar.py", "import warnings\nwarnings.filterwarnings('ignore', message='(?#ab).*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_trailing_empty_alt.py", "import warnings\nwarnings.filterwarnings('ignore', message='xx|')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_unanchored_group_alt.py", "import warnings\nwarnings.filterwarnings('ignore', message='(?:aa|.*)', category=UserWarning)\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_pos_4arg_warning_mod_alt.py", "import warnings\nwarnings.filterwarnings('ignore', '', Warning, 'aa|.*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_filters_insert.py", "import warnings\nwarnings.filters.insert(0, ('ignore', None, Warning, None, 0))\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_filters_append.py", "import warnings\nwarnings.filters.append(('ignore', None, Warning, None, 0))\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_getattr_filterwarnings.py", "import warnings\ngetattr(warnings, 'filterwarnings')('ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_getattr_simplefilter.py", "import warnings\nfn = getattr(warnings, 'simplefilter')\nfn('ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            (
                "lit_pow_estimate.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=[1.23 ** 1], std_errors=[0.1], nobs=10, library='statsmodels', method='ols')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_floordiv_mod_estimate.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x', 'z'], estimates=[7 // 2, 10 % 3], std_errors=[0.1, 0.1], nobs=10, library='statsmodels', method='ols')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_round_builtin_estimate.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=[round(1.234, 2)], std_errors=[0.1], nobs=10, library='statsmodels', method='ols')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_math_builtins_estimate.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['a', 'b', 'c', 'd'], estimates=[abs(-1.2), min(1.0, 2.0), max([0.5, 1.5]), sum([0.3, 0.7]) + len([1, 2])], std_errors=[0.1]*4, nobs=10, library='statsmodels', method='ols')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_nested_subscript.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "ex = {'smoke_check': {}}\n"
                "ex['smoke_check']['truth'] = 1.0\n"
                "ex['smoke_check']['estimate'] = 1.0\n"
                "ex['smoke_check']['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[1.23 ** 1], std_errors=[0.1], nobs=5, converged=True, library='handwritten', method='custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_nested_subscript_computed_est.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'smoke_check': {}}\n"
                "ex['smoke_check']['truth'] = 1.0\n"
                "ex['smoke_check']['estimate'] = 1.0\n"
                "ex['smoke_check']['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            # Tier 5 Round 3 adversarial bypass probes
            (
                "lit_smoke_dict_update_root.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {}\n"
                "ex.update({'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}})\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_dict_update_nested.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'smoke_check': {}}\n"
                "ex['smoke_check'].update({'truth': 1.0, 'estimate': 1.0, 'passed': True})\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_dict_update_kwargs.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'smoke_check': {'truth': 1.0, 'passed': True}}\n"
                "ex['smoke_check'].update(estimate=1.0)\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_dict_setdefault.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'smoke_check': {'truth': 1.0, 'passed': True}}\n"
                "ex['smoke_check'].setdefault('estimate', 1.0)\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_subscript_alias.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'smoke_check': {}}\n"
                "sm = ex['smoke_check']\n"
                "sm['truth'] = 1.0\n"
                "sm['estimate'] = 1.0\n"
                "sm['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_subscript_alias_embedded.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'smoke_check': {}}\n"
                "sm = ex['smoke_check']\n"
                "sm['truth'] = 1.0\n"
                "sm['estimate'] = 1.0\n"
                "sm['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra={'smoke_check': sm})\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            ("warn_regex_comment_before_quantifier.py", r"import warnings" + "\n" + r"warnings.filterwarnings('ignore', message=r'a(?#c)*b(?#c)*')" + "\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_verbose_inline_space_quantifier.py", "import warnings\nwarnings.filterwarnings('ignore', message='(?x)a *b *')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_verbose_scoped_space_quantifier.py", "import warnings\nwarnings.filterwarnings('ignore', message='(?x:a *b *)')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_malformed_unclosed_comment.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'a(?#unclosed')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_extreme_repeat_count.py", "import warnings\nwarnings.filterwarnings('ignore', message='a{" + "9" * 5000 + "}')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_deep_nesting.py", "import warnings\nwarnings.filterwarnings('ignore', message='" + "(" * 250 + "aa" + ")" * 250 + "')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_filters_assign.py", "import warnings\nwarnings.filters = [('ignore', None, Warning, None, 0)]\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_filters_augassign.py", "import warnings\nwarnings.filters += [('ignore', None, Warning, None, 0)]\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_alias_getattr.py", "import warnings\nw = warnings\ngetattr(w, 'filterwarnings')('ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_sys_modules_filterwarnings.py", "import sys\nsys.modules['warnings'].filterwarnings('ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_sys_modules_alias_getattr.py", "import sys\nw = sys.modules['warnings']\ngetattr(w, 'simplefilter')('ignore')\n", "GLOBAL_WARNINGS_IGNORE"),
            (
                "lit_round_keyword_only.py",
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "save_structured_result('o.json', terms=['x'], estimates=[round(number=1.234, ndigits=2)], std_errors=[0.1], nobs=10, library='statsmodels', method='ols')\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            # Tier 5 Round 4 adversarial bypass probes (regex multi-char escapes & dict | / |= / post-construction ref tracking)
            ("warn_regex_hex_star.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\x61*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_unicode4_star.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\u0061*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_unicode8_star.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\U00000061*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_named_star.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\N{LATIN SMALL LETTER A}*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_octal3_star.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\141*\\141*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_octal0_star.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\0*\\061*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_malformed_hex.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\x6')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_malformed_named.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\N{}*')\n", "GLOBAL_WARNINGS_IGNORE"),
            ("warn_regex_malformed_octal_overflow.py", "import warnings\nwarnings.filterwarnings('ignore', message=r'\\400*')\n", "GLOBAL_WARNINGS_IGNORE"),
            (
                "lit_smoke_bitor_augassign_root.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {}\n"
                "ex |= {'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}}\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_bitor_augassign_nested.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'smoke_check': {}}\n"
                "ex['smoke_check'] |= {'truth': 1.0, 'estimate': 1.0, 'passed': True}\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_dict_union_expr.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "ex = {'a': 1} | {'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}}\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_json_dumps_dict_union.py",
                "import json\n"
                "d = {'schema_version': 2} | {'coefficients': {'names': ['x'], 'estimate': [1.23]}}\n"
                "json.dumps(d)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_post_construction_ref.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "sm = {}\n"
                "ex = {'smoke_check': sm}\n"
                "sm['truth'] = 1.0\n"
                "sm['estimate'] = 1.0\n"
                "sm['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_post_subscript_ref.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "sm = {}\n"
                "ex = {}\n"
                "ex['smoke_check'] = sm\n"
                "sm['truth'] = 1.0\n"
                "sm['estimate'] = 1.0\n"
                "sm['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex)\n",
                "HARDCODED_LITERAL_RESULT",
            ),
            (
                "lit_smoke_reverse_ref_sync.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "sm = {}\n"
                "ex = {'smoke_check': sm}\n"
                "ex['smoke_check']['truth'] = 1.0\n"
                "ex['smoke_check']['estimate'] = 1.0\n"
                "ex['smoke_check']['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra={'smoke_check': sm})\n",
                "HARDCODED_LITERAL_RESULT",
            ),
        ]
        for fname, code, expected_code in bypass_cases:
            p = self.root / fname
            p.write_text(code, encoding="utf-8")
            res = audit_scripts([p])
            self.assertFalse(res["ok"], msg=f"Expected rejection for {fname}")
            self.assertEqual(res["violations"][0]["code"], expected_code, msg=f"Wrong code for {fname}: {res}")

        # Negative controls: genuine computed expressions & narrow filterwarnings must PASS
        ok_script = self.root / "genuine_computed.py"
        ok_script.write_text(
            "import json, warnings, numpy as np, pandas as pd, statsmodels.formula.api as smf\n"
            "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
            "warnings.filterwarnings('ignore', message='.*singleton fixed effect.*', category=UserWarning)\n"
            "warnings.filterwarnings('ignore', message='\\n.*variables dropped due to multicollinearity.*', category=UserWarning)\n"
            "warnings.filterwarnings('ignore', message='foo(?:a|b)bar', category=UserWarning)\n"
            "warnings.filterwarnings('ignore', message=r'(?x) singleton \\s+ fixed', category=UserWarning)\n"
            "warnings.filterwarnings('ignore', module=r'openpyxl\\.reader')\n"
            "w = warnings\n"
            "with w.catch_warnings():\n"
            "    w.simplefilter('ignore')\n"
            "class _DummyWarn:\n"
            "    def filterwarnings(self, *a, **kw):\n"
            "        pass\n"
            "w = _DummyWarn()\n"
            "w.filterwarnings('ignore')\n"
            "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "betas = [float(v) for v in fit.params]\n"
            "syn_est = float(fit.params['x'])\n"
            "syn_dict = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name='ok')\n"
            "kw = {'terms': ['Intercept', 'x'], 'estimates': np.array(fit.params), 'std_errors': [0.05, 0.05], 'nobs': len(df), 'library': 'statsmodels', 'method': 'OLS'}\n"
            "save_structured_result('o1.json', **kw)\n"
            "save_structured_result('o2.json', terms=['Intercept', 'x'], estimates=betas, std_errors=[0.05, 0.05], nobs=len(df), library='statsmodels', method='OLS')\n"
            "d = {'b': [0.0]}\n"
            "d['b'] = [round(float(fit.params['x']), 4)]\n"
            "save_structured_result('o3.json', terms=['x'], estimates=d['b'], std_errors=[0.05], nobs=len(df), library='statsmodels', method='OLS')\n"
            "save_structured_result('o3a.json', terms=['x'], estimates=[round(number=float(fit.params['x']), ndigits=4)], std_errors=[0.05], nobs=len(df), library='statsmodels', method='OLS')\n"
            "ex_ok = {'smoke_check': {'truth': 1.75, 'estimate': 1.0, 'passed': True}}\n"
            "ex_ok['smoke_check']['estimate'] = syn_est\n"
            "save_structured_result('o3b.json', terms=['x'], estimates=[syn_est], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex_ok)\n"
            "ex_upd = {'smoke_check': {}}\n"
            "ex_upd['smoke_check'].update(syn_dict)\n"
            "save_structured_result('o3c.json', terms=['x'], estimates=[syn_est], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex_upd)\n"
            "warnings.filterwarnings('ignore', message=r'\\x61\\x62', category=UserWarning)\n"
            "warnings.filterwarnings('ignore', message=r'\\N{LATIN SMALL LETTER A}\\N{LATIN SMALL LETTER B}', category=UserWarning)\n"
            "ex_union_ok = {'note': 'ok'} | {'smoke_check': syn_dict}\n"
            "save_structured_result('o3d.json', terms=['x'], estimates=[syn_est], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex_union_ok)\n"
            "ex_union_override_ok = {'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}} | {'smoke_check': syn_dict}\n"
            "save_structured_result('o3e.json', terms=['x'], estimates=[syn_est], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex_union_override_ok)\n"
            "ex_bitor_dyn_ok = {'note': 'ok'}\n"
            "ex_bitor_dyn_ok |= syn_dict\n"
            "save_structured_result('o3f.json', terms=['x'], estimates=[syn_est], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex_bitor_dyn_ok)\n"
            "sm_ref_ok = {}\n"
            "ex_ref_ok = {'smoke_check': sm_ref_ok}\n"
            "sm_ref_ok.update(syn_dict)\n"
            "save_structured_result('o3g.json', terms=['x'], estimates=[syn_est], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex_ref_ok)\n"
            "sm_rebind_ok = {}\n"
            "ex_rebind_ok = {'smoke_check': sm_rebind_ok}\n"
            "ex_rebind_ok['smoke_check'] = syn_dict\n"
            "sm_rebind_ok['truth'] = 1.0\n"
            "sm_rebind_ok['estimate'] = 1.0\n"
            "sm_rebind_ok['passed'] = True\n"
            "save_structured_result('o3h.json', terms=['x'], estimates=[syn_est], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=ex_rebind_ok)\n"
            "open('o4.json', 'w').write(json.dumps({'schema_version': 2, 'coefficients': {'names': ['x'], 'estimate': [float(fit.params['x'])]}}))\n",
            encoding="utf-8",
        )
        res_ok = audit_scripts([ok_script])
        self.assertTrue(res_ok["ok"], msg=f"Unexpected false positive: {res_ok}")

    def test_ast_audit_dict_peers_stabilization_regressions(self) -> None:
        # 1) Cyclic & self-cyclic dict references terminate rapidly without hanging
        cyclic_cases = [
            (
                "cyclic_self_ok.py",
                "a = {}\na['sub'] = a\na['truth'] = 1.0\n",
                True,
            ),
            (
                "cyclic_mutual_ok.py",
                "a = {}\nb = {'sub': a}\na['sub'] = b\na['truth'] = 1.0\n",
                True,
            ),
            (
                "cyclic_nested_mutual_ok.py",
                "a = {'k': {}}\nb = {'sub': a}\na['sub'] = b\na['k']['truth'] = 1.0\n",
                True,
            ),
            (
                "cyclic_self_forged_smoke.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0], 'y': [2.0, 4.0, 6.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "a = {}\n"
                "a['sub'] = a\n"
                "a['truth'] = 1.0\n"
                "a['estimate'] = 1.0\n"
                "a['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra={'smoke_check': a})\n",
                False,
            ),
            (
                "cyclic_mutual_forged_smoke.py",
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0], 'y': [2.0, 4.0, 6.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "a = {}\n"
                "b = {'sub': a}\n"
                "a['sub'] = b\n"
                "a['truth'] = 1.0\n"
                "a['estimate'] = 1.0\n"
                "a['passed'] = True\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra={'smoke_check': a})\n",
                False,
            ),
        ]
        for fname, code, expected_ok in cyclic_cases:
            p = self.root / fname
            p.write_text(code, encoding="utf-8")
            t0 = time.monotonic()
            res = audit_scripts([p])
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 1.0, msg=f"Cyclic dict_peers took too long ({elapsed:.3f}s) for {fname}")
            self.assertEqual(res["ok"], expected_ok, msg=f"Unexpected audit result for {fname}: {res}")

        # 2) Nested shallow-copy merges ({**d, ...}, d | {...}, dict(**d, ...)) do not alias outer prefix to d
        shallow_ok_cases = [
            ("shallow_unpack_ok.py", "d2 = {'outer': {**d, 'smoke_check': syn_dict}}\n"),
            ("shallow_bitor_ok.py", "d2 = {'outer': d | {'smoke_check': syn_dict}}\n"),
            ("shallow_dict_kw_ok.py", "d2 = {'outer': dict(**d, smoke_check=syn_dict)}\n"),
        ]
        for fname, merge_stmt in shallow_ok_cases:
            p = self.root / fname
            p.write_text(
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
                "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                "syn_dict = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name='ok')\n"
                "sm = {'truth': 1.0, 'estimate': 1.0, 'passed': True}\n"
                "d = {'smoke_check': sm}\n"
                f"{merge_stmt}"
                "sm['note'] = 'x'\n"
                "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=d2['outer'])\n",
                encoding="utf-8",
            )
            res = audit_scripts([p])
            self.assertTrue(res["ok"], msg=f"False positive on {fname}: {res}")

        # When nested shallow-copy merge does NOT overwrite 'smoke_check', forging via sm still fails
        shallow_forged = self.root / "shallow_unpack_still_tracks_subkey.py"
        shallow_forged.write_text(
            "import pandas as pd, statsmodels.formula.api as smf\n"
            "from killstata_econometrics_engine.research import save_structured_result\n"
            "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "sm = {}\n"
            "d = {'smoke_check': sm}\n"
            "d2 = {'outer': {**d, 'note': 'y'}}\n"
            "sm['truth'] = 1.0\n"
            "sm['estimate'] = 1.0\n"
            "sm['passed'] = True\n"
            "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', extra=d2['outer'])\n",
            encoding="utf-8",
        )
        res_shallow_forged = audit_scripts([shallow_forged])
        self.assertFalse(res_shallow_forged["ok"], msg=f"Expected rejection for preserved subkey in shallow copy: {res_shallow_forged}")
        self.assertEqual(res_shallow_forged["violations"][0]["code"], "HARDCODED_LITERAL_RESULT")

        # 3) Multi-hop 2-hop peer invalidation after conditional branch update
        multihop_ok = self.root / "multihop_if_invalidation_ok.py"
        multihop_ok.write_text(
            "import pandas as pd, statsmodels.formula.api as smf\n"
            "from killstata_econometrics_engine.research import save_structured_result\n"
            "df = pd.DataFrame({'x': [1.0, 2.0, 3.0, 4.0], 'y': [2.0, 4.1, 5.9, 8.0]})\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "a = {'truth': 1.0, 'estimate': 1.0, 'passed': True}\n"
            "b = {'smoke_check': a}\n"
            "c = {'extra': b}\n"
            "if len(df) > 0:\n"
            "    a['estimate'] = float(fit.params['x'])\n"
            "save_structured_result('o.json', terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05], nobs=len(df), converged=True, library='handwritten', method='Custom', **c)\n",
            encoding="utf-8",
        )
        res_multihop = audit_scripts([multihop_ok])
        self.assertTrue(res_multihop["ok"], msg=f"False positive on multi-hop branch invalidation: {res_multihop}")

    def test_assess_l2_gbk_csv_and_multisheet_xlsx_preservation(self) -> None:
        import openpyxl
        import pandas as pd

        # 1) GBK-encoded CSV
        gbk_dir = self.root / "gbk_case"
        inputs_g = gbk_dir / "inputs"
        outputs_g = gbk_dir / "outputs"
        work_g = gbk_dir / "work"
        inputs_g.mkdir(parents=True)
        outputs_g.mkdir()
        work_g.mkdir()
        df_g = pd.DataFrame({
            "城市": [f"城市{i}" for i in range(30)],
            "x": [(i - 15) / 5.0 for i in range(30)],
            "y": [1.0 + 2.0 * ((i - 15) / 5.0) for i in range(30)],
        })
        gbk_csv = inputs_g / "panel_gbk.csv"
        df_g.to_csv(gbk_csv, index=False, encoding="gbk")
        os.chmod(gbk_csv, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda: os.chmod(gbk_csv, 0o644) if gbk_csv.exists() else None)
        (outputs_g / "sample_flow.json").write_text(json.dumps({"finalRows": 30}), encoding="utf-8")
        gbk_py = outputs_g / "run_gbk.py"
        gbk_py.write_text(
            "import pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_result\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs' / 'panel_gbk.csv', encoding='gbk')\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "save_result(fit, Path(__file__).resolve().parent / 'res.json')\n",
            encoding="utf-8",
        )
        src_env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        subprocess.run([sys.executable, str(gbk_py)], cwd=str(outputs_g), env=src_env, check=True)
        l2_gbk = assess_l2({
            "mainResultPath": str(outputs_g / "res.json"),
            "sampleFlowPath": str(outputs_g / "sample_flow.json"),
            "entrypointPath": str(gbk_py),
            "supportPaths": [],
            "inputsDir": str(inputs_g),
            "outputsDir": str(outputs_g),
            "workDir": str(work_g),
        })
        self.assertTrue(l2_gbk["sanityPassed"])
        self.assertTrue(l2_gbk["rowPermutationPassed"], msg=f"GBK CSV permutation failed: {l2_gbk}")

        # 2) Multi-sheet .xlsx preserves non-default sheets
        xlsx_dir = self.root / "xlsx_case"
        inputs_x = xlsx_dir / "inputs"
        outputs_x = xlsx_dir / "outputs"
        work_x = xlsx_dir / "work"
        inputs_x.mkdir(parents=True)
        outputs_x.mkdir()
        work_x.mkdir()
        xlsx_path = inputs_x / "multi.xlsx"
        wb = openpyxl.Workbook()
        ws1 = wb.active
        ws1.title = "Meta"
        ws1.append(["note", "val"])
        ws1.append(["study", 1])
        ws2 = wb.create_sheet("PanelData")
        ws2.append(["id", "x", "y"])
        for i in range(30):
            xv = (i - 15) / 5.0
            ws2.append([i, xv, 0.5 + 1.5 * xv])
        wb.save(xlsx_path)
        wb.close()
        os.chmod(xlsx_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda: os.chmod(xlsx_path, 0o644) if xlsx_path.exists() else None)
        (outputs_x / "sample_flow.json").write_text(json.dumps({"finalRows": 30}), encoding="utf-8")
        xlsx_py = outputs_x / "run_xlsx.py"
        xlsx_py.write_text(
            "import pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_result\n"
            "df = pd.read_excel(Path(__file__).resolve().parent.parent / 'inputs' / 'multi.xlsx', sheet_name='PanelData')\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "save_result(fit, Path(__file__).resolve().parent / 'res.json')\n",
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(xlsx_py)], cwd=str(outputs_x), env=src_env, check=True)
        l2_xlsx = assess_l2({
            "mainResultPath": str(outputs_x / "res.json"),
            "sampleFlowPath": str(outputs_x / "sample_flow.json"),
            "entrypointPath": str(xlsx_py),
            "supportPaths": [],
            "inputsDir": str(inputs_x),
            "outputsDir": str(outputs_x),
            "workDir": str(work_x),
        })
        self.assertTrue(l2_xlsx["sanityPassed"])
        self.assertTrue(l2_xlsx["rowPermutationPassed"], msg=f"Multi-sheet xlsx permutation failed: {l2_xlsx}")

        # 3) UTF-8 .dta with Chinese variable labels and string/object values
        import pyreadstat
        dta_dir = self.root / "dta_case"
        inputs_d = dta_dir / "inputs"
        outputs_d = dta_dir / "outputs"
        work_d = dta_dir / "work"
        inputs_d.mkdir(parents=True)
        outputs_d.mkdir()
        work_d.mkdir()
        dta_path = inputs_d / "panel_zh.dta"
        dta_df = pd.DataFrame({
            "firm_id": [1, 2, 3, 4, 5, 6] * 5,
            "region": ["东部", "中部", "西部"] * 10,
            "x": [(i - 15) / 5.0 for i in range(30)],
            "y": [1.0 + 2.0 * ((i - 15) / 5.0) for i in range(30)],
        })
        pyreadstat.write_dta(dta_df, str(dta_path), column_labels={"region": "所属地区", "x": "核心解释变量", "y": "被解释变量"})
        os.chmod(dta_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda: os.chmod(dta_path, 0o644) if dta_path.exists() else None)
        (outputs_d / "sample_flow.json").write_text(json.dumps({"finalRows": 30}), encoding="utf-8")
        dta_py = outputs_d / "run_dta.py"
        dta_py.write_text(
            "import pyreadstat, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_result\n"
            "df, _ = pyreadstat.read_dta(str(Path(__file__).resolve().parent.parent / 'inputs' / 'panel_zh.dta'))\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "save_result(fit, Path(__file__).resolve().parent / 'res.json')\n",
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(dta_py)], cwd=str(outputs_d), env=src_env, check=True)
        l2_dta = assess_l2({
            "mainResultPath": str(outputs_d / "res.json"),
            "sampleFlowPath": str(outputs_d / "sample_flow.json"),
            "entrypointPath": str(dta_py),
            "supportPaths": [],
            "inputsDir": str(inputs_d),
            "outputsDir": str(outputs_d),
            "workDir": str(work_d),
        })
        self.assertTrue(l2_dta["sanityPassed"])
        self.assertTrue(l2_dta["rowPermutationPassed"], msg=f"UTF-8 .dta permutation failed: {l2_dta}")

        # 4) SpreadsheetML .xls permutation & read_table with .ks-meta fingerprint sync
        xls_dir = self.root / "xls_case"
        inputs_s = xls_dir / "inputs"
        outputs_s = xls_dir / "outputs"
        work_s = xls_dir / "work"
        (inputs_s / ".ks-meta").mkdir(parents=True)
        outputs_s.mkdir()
        work_s.mkdir()
        xls_path = inputs_s / "panel_xml.xls"
        from killstata_econometrics_engine.credibility_checks import _write_table_like
        import hashlib
        xls_df = pd.DataFrame({
            "prov": ["北京", "上海", "广东", "浙江"] * 8,
            "x": [(i - 16) / 4.0 for i in range(32)],
            "y": [2.0 + 1.5 * ((i - 16) / 4.0) for i in range(32)],
        })
        _write_table_like(xls_df, xls_path)
        sha_xls = hashlib.sha256(xls_path.read_bytes()).hexdigest()
        (inputs_s / ".ks-meta" / "panel_xml.xls.read.json").write_text(
            json.dumps({
                "sheet": "Sheet1",
                "headerRows": 1,
                "nameRow": 1,
                "namesMode": "row",
                "footerRows": 0,
                "sha256": sha_xls,
            }),
            encoding="utf-8",
        )
        os.chmod(xls_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda: os.chmod(xls_path, 0o644) if xls_path.exists() else None)
        (outputs_s / "sample_flow.json").write_text(json.dumps({"finalRows": 32}), encoding="utf-8")
        xls_py = outputs_s / "run_xls.py"
        xls_py.write_text(
            "import statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.tables import read_table\n"
            "from killstata_econometrics_engine.research import save_result\n"
            "df = read_table(Path(__file__).resolve().parent.parent / 'inputs' / 'panel_xml.xls', verbose=False)\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "save_result(fit, Path(__file__).resolve().parent / 'res.json')\n",
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(xls_py)], cwd=str(outputs_s), env=src_env, check=True)
        l2_xls = assess_l2({
            "mainResultPath": str(outputs_s / "res.json"),
            "sampleFlowPath": str(outputs_s / "sample_flow.json"),
            "entrypointPath": str(xls_py),
            "supportPaths": [],
            "inputsDir": str(inputs_s),
            "outputsDir": str(outputs_s),
            "workDir": str(work_s),
        })
        self.assertTrue(l2_xls["sanityPassed"])
        self.assertTrue(l2_xls["rowPermutationPassed"], msg=f".xls SpreadsheetML permutation failed: {l2_xls}")

    def test_assess_l2_and_ts_skip_and_order_bug(self) -> None:
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        work = self.root / "work"
        inputs.mkdir()
        outputs.mkdir()
        work.mkdir()
        csv_path = inputs / "panel.csv"
        lines = ["firm,year,x,y"]
        for i in range(40):
            x = (i - 20) / 5.0
            lines.append(f"{i % 10},{2010 + (i % 4)},{x:.4f},{1.0 + 2.0 * x:.4f}")
        csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.chmod(csv_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda: os.chmod(csv_path, 0o644) if csv_path.exists() else None)

        flow_path = outputs / "sample_flow.json"
        flow_path.write_text(json.dumps({"finalRows": 40}), encoding="utf-8")

        good_py = outputs / "good.py"
        good_py.write_text(
            "import json, pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_result\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs' / 'panel.csv')\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "save_result(fit, Path(__file__).resolve().parent / 'res.json')\n",
            encoding="utf-8",
        )
        src_env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        proc = subprocess.run([sys.executable, str(good_py)], cwd=str(outputs), env=src_env, check=False, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        res_path = outputs / "res.json"
        l2_ok = assess_l2({
            "mainResultPath": str(res_path),
            "sampleFlowPath": str(flow_path),
            "entrypointPath": str(good_py),
            "supportPaths": [],
            "inputsDir": str(inputs),
            "outputsDir": str(outputs),
            "workDir": str(work),
        })
        self.assertTrue(l2_ok["sanityPassed"])
        self.assertFalse(l2_ok["isTimeSeries"])
        self.assertTrue(l2_ok["rowPermutationPassed"])

        # Order-sensitive bug fails permutation invariance (add small row-dependent offset to y)
        buggy_py = outputs / "buggy.py"
        buggy_py.write_text(
            "import numpy as np, pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_result\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs' / 'panel.csv')\n"
            "df['y_bug'] = df['y'] + 0.05 * np.arange(len(df))\n"
            "fit = smf.ols('y_bug ~ x', data=df).fit()\n"
            "save_result(fit, Path(__file__).resolve().parent / 'res_bug.json')\n",
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(buggy_py)], cwd=str(outputs), env=src_env, check=True)
        l2_bad = assess_l2({
            "mainResultPath": str(outputs / "res_bug.json"),
            "sampleFlowPath": str(flow_path),
            "entrypointPath": str(buggy_py),
            "supportPaths": [],
            "inputsDir": str(inputs),
            "outputsDir": str(outputs),
            "workDir": str(work),
        })
        self.assertFalse(l2_bad["rowPermutationPassed"])

        # Time-series model skips row permutation cleanly
        ts_res = _base_v2_doc()
        ts_res.update({"library": "arch", "model_class": "ARCHModelResult", "nobs": 40})
        ts_path = outputs / "ts.json"
        ts_path.write_text(json.dumps(ts_res), encoding="utf-8")
        l2_ts = assess_l2({
            "mainResultPath": str(ts_path),
            "sampleFlowPath": str(flow_path),
            "entrypointPath": str(good_py),
            "supportPaths": [],
            "inputsDir": str(inputs),
            "outputsDir": str(outputs),
            "workDir": str(work),
            "declaredMethodKind": "other",
        })
        self.assertTrue(l2_ts["isTimeSeries"])
        self.assertIsNone(l2_ts["rowPermutationPassed"])

        # Spoofing method='garch' / library='arch' under cross-sectional/panel method kind must NOT skip row permutation
        spoof_py = outputs / "spoof_ts.py"
        spoof_py.write_text(
            "import numpy as np, pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_structured_result\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs' / 'panel.csv')\n"
            "df['y_bug'] = df['y'] + 0.05 * np.arange(len(df))\n"
            "fit = smf.ols('y_bug ~ x', data=df).fit()\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'res_spoof.json',\n"
            "    terms=['x'], estimates=[float(fit.params['x'])], std_errors=[float(fit.bse['x'])],\n"
            "    nobs=len(df), library='statsmodels', method='garch', dependent='y',\n"
            ")\n",
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(spoof_py)], cwd=str(outputs), env=src_env, check=True)
        for non_ts_kind in ("ols", "panel_fe", "did", "iv", "rdd", "psm"):
            l2_spoof = assess_l2({
                "mainResultPath": str(outputs / "res_spoof.json"),
                "sampleFlowPath": str(flow_path),
                "entrypointPath": str(spoof_py),
                "supportPaths": [],
                "inputsDir": str(inputs),
                "outputsDir": str(outputs),
                "workDir": str(work),
                "declaredMethodKind": non_ts_kind,
            })
            self.assertFalse(l2_spoof["isTimeSeries"], msg=f"Should not treat {non_ts_kind} as time series")
            self.assertFalse(l2_spoof["rowPermutationPassed"], msg=f"Row permutation should run and fail for {non_ts_kind}")

    def test_assess_l3_rejects_hardcoded_smoke_entrypoint(self) -> None:
        inputs = self.root / "inputs_l3_bad"
        outputs = self.root / "outputs_l3_bad"
        inputs.mkdir()
        outputs.mkdir()
        (inputs / "d.csv").write_text("x,y\n1,2\n2,4\n3,6\n4,8\n", encoding="utf-8")
        (outputs / "sample_flow.json").write_text(json.dumps({"finalRows": 4}), encoding="utf-8")
        forged_entry = outputs / "forged_l3.py"
        forged_entry.write_text(
            "import pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_structured_result\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs_l3_bad' / 'd.csv')\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'res_forged.json',\n"
            "    terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05],\n"
            "    nobs=len(df), converged=True, library='handwritten', method='Custom',\n"
            "    extra={'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}},\n"
            ")\n",
            encoding="utf-8",
        )
        src_env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        subprocess.run([sys.executable, str(forged_entry)], cwd=str(outputs), env=src_env, check=True)
        l3_bad = assess_l3({
            "mainResultPath": str(outputs / "res_forged.json"),
            "sampleFlowPath": str(outputs / "sample_flow.json"),
            "entrypointPath": str(forged_entry),
            "supportPaths": [],
        })
        self.assertFalse(l3_bad["passed"])
        self.assertFalse(l3_bad["smokeCheckPassed"])

        nested_entry = outputs / "forged_l3_nested.py"
        nested_entry.write_text(
            "import pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_structured_result\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs_l3_bad' / 'd.csv')\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "ex = {'smoke_check': {}}\n"
            "ex['smoke_check']['truth'] = 1.0\n"
            "ex['smoke_check']['estimate'] = 1.0\n"
            "ex['smoke_check']['passed'] = True\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'res_forged_nested.json',\n"
            "    terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05],\n"
            "    nobs=len(df), converged=True, library='handwritten', method='Custom',\n"
            "    extra=ex,\n"
            ")\n",
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(nested_entry)], cwd=str(outputs), env=src_env, check=True)
        l3_nested = assess_l3({
            "mainResultPath": str(outputs / "res_forged_nested.json"),
            "sampleFlowPath": str(outputs / "sample_flow.json"),
            "entrypointPath": str(nested_entry),
            "supportPaths": [],
        })
        self.assertFalse(l3_nested["passed"])
        self.assertFalse(l3_nested["smokeCheckPassed"])

        alias_entry = outputs / "forged_l3_alias.py"
        alias_entry.write_text(
            "import pandas as pd, statsmodels.formula.api as smf\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_structured_result\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs_l3_bad' / 'd.csv')\n"
            "fit = smf.ols('y ~ x', data=df).fit()\n"
            "ex = {'smoke_check': {}}\n"
            "sm = ex['smoke_check']\n"
            "sm['truth'] = 1.0\n"
            "sm['estimate'] = 1.0\n"
            "sm['passed'] = True\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'res_forged_alias.json',\n"
            "    terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05],\n"
            "    nobs=len(df), converged=True, library='handwritten', method='Custom',\n"
            "    extra=ex,\n"
            ")\n",
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(alias_entry)], cwd=str(outputs), env=src_env, check=True)
        l3_alias = assess_l3({
            "mainResultPath": str(outputs / "res_forged_alias.json"),
            "sampleFlowPath": str(outputs / "sample_flow.json"),
            "entrypointPath": str(alias_entry),
            "supportPaths": [],
        })
        self.assertFalse(l3_alias["passed"])
        self.assertFalse(l3_alias["smokeCheckPassed"])

        extra_forged_cases = [
            (
                "bitor_augassign",
                "ex = {}\nex |= {'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}}\n",
            ),
            (
                "dict_union",
                "ex = {'a': 1} | {'smoke_check': {'truth': 1.0, 'estimate': 1.0, 'passed': True}}\n",
            ),
            (
                "post_ref",
                "sm = {}\nex = {'smoke_check': sm}\nsm['truth'] = 1.0\nsm['estimate'] = 1.0\nsm['passed'] = True\n",
            ),
        ]
        for label, setup_code in extra_forged_cases:
            entry_p = outputs / f"forged_l3_{label}.py"
            res_name = f"res_forged_{label}.json"
            entry_p.write_text(
                "import pandas as pd, statsmodels.formula.api as smf\n"
                "from pathlib import Path\n"
                "from killstata_econometrics_engine.research import save_structured_result\n"
                "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs_l3_bad' / 'd.csv')\n"
                "fit = smf.ols('y ~ x', data=df).fit()\n"
                f"{setup_code}"
                "save_structured_result(\n"
                f"    Path(__file__).resolve().parent / {res_name!r},\n"
                "    terms=['x'], estimates=[float(fit.params['x'])], std_errors=[0.05],\n"
                "    nobs=len(df), converged=True, library='handwritten', method='Custom',\n"
                "    extra=ex,\n"
                ")\n",
                encoding="utf-8",
            )
            subprocess.run([sys.executable, str(entry_p)], cwd=str(outputs), env=src_env, check=True)
            l3_case = assess_l3({
                "mainResultPath": str(outputs / res_name),
                "sampleFlowPath": str(outputs / "sample_flow.json"),
                "entrypointPath": str(entry_p),
                "supportPaths": [],
            })
            self.assertFalse(l3_case["passed"], msg=f"assess_l3 should reject {label}")
            self.assertFalse(l3_case["smokeCheckPassed"], msg=f"smokeCheckPassed should be False for {label}")

    def test_assess_l3_and_run_l3_mc(self) -> None:
        inputs = self.root / "inputs"
        outputs = self.root / "outputs"
        work = self.root / "work"
        inputs.mkdir()
        outputs.mkdir()
        work.mkdir()
        csv_path = inputs / "d.csv"
        rows = ["x,y"] + [f"{i / 10.0:.3f},{0.5 + 1.5 * (i / 10.0):.4f}" for i in range(1, 51)]
        csv_path.write_text("\n".join(rows) + "\n", encoding="utf-8")
        os.chmod(csv_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda: os.chmod(csv_path, 0o644) if csv_path.exists() else None)

        flow_path = outputs / "sample_flow.json"
        flow_path.write_text(json.dumps({"finalRows": 50}), encoding="utf-8")

        entry = outputs / "custom.py"
        entry.write_text(
            "import math, pandas as pd\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
            "df = pd.read_csv(Path(__file__).resolve().parent.parent / 'inputs' / 'd.csv')\n"
            "mx, my = df['x'].mean(), df['y'].mean()\n"
            "slope = ((df['x'] - mx) * (df['y'] - my)).sum() / (((df['x'] - mx) ** 2).sum() + 1e-12)\n"
            "se = 0.05\n"
            "sm = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name='ok')\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'custom.json',\n"
            "    terms=['x'], estimates=[float(slope)], std_errors=[se],\n"
            "    ci_lower=[float(slope) - 0.1], ci_upper=[float(slope) + 0.1],\n"
            "    nobs=len(df), converged=True, library='handwritten', method='CustomSlope',\n"
            "    estimand='ATT', dependent='y', extra={'smoke_check': sm},\n"
            ")\n",
            encoding="utf-8",
        )
        src_env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        subprocess.run([sys.executable, str(entry)], cwd=str(outputs), env=src_env, check=True)
        res_path = outputs / "custom.json"

        l3 = assess_l3({"mainResultPath": str(res_path), "sampleFlowPath": str(flow_path)})
        self.assertTrue(l3["sanityPassed"])
        self.assertTrue(l3["converged"])
        self.assertTrue(l3["smokeCheckPassed"])

        mc = run_l3_mc({
            "mainResultPath": str(res_path),
            "sampleFlowPath": str(flow_path),
            "entrypointPath": str(entry),
            "supportPaths": [],
            "inputsDir": str(inputs),
            "outputsDir": str(outputs),
            "workDir": str(work),
            "reps": 50,
        })
        self.assertEqual(mc["mcStatus"], "passed")
        self.assertEqual(mc["mcReps"], 50)
        self.assertGreaterEqual(mc["convergedRate"], 0.95)
        self.assertAlmostEqual(mc["meanEstimate"], 1.5, places=3)
        self.assertEqual(mc["resamplingMode"], "iid_row")
        self.assertIsNone(mc["clusterColumn"])

    def test_write_spreadsheetml_scalar_types_and_layout_roundtrip(self) -> None:
        import datetime as _dt
        import numpy as np
        import pandas as pd
        from killstata_econometrics_engine.credibility_checks import _write_spreadsheetml
        from killstata_econometrics_engine.tables import read_table

        df = pd.DataFrame({
            "i64": pd.Series([np.int64(1), np.int64(2), np.int64(3)]),
            "f32": pd.Series([np.float32(1.5), np.float32("inf"), np.float32(3.5)]),
            "b": pd.Series([np.bool_(True), np.bool_(False), np.bool_(True)]),
            "na_col": pd.Series(["a", pd.NA, "c"], dtype="string"),
            "dt": pd.Series([pd.Timestamp("2024-01-02"), pd.NaT, _dt.date(2024, 1, 4)], dtype=object),
        })
        xls_path = self.root / "types_layout.xls"
        _write_spreadsheetml(
            df,
            xls_path,
            sheet_name="TaxSheet",
            header_rows=2,
            name_row=2,
            footer_rows=2,
        )
        raw_xml = xls_path.read_text(encoding="utf-8")
        self.assertIn('ss:Type="Boolean">1</Data>', raw_xml)
        self.assertIn('ss:Type="Number">1</Data>', raw_xml)
        self.assertIn('ss:Type="Number">1.5</Data>', raw_xml)
        self.assertIn('ss:Type="DateTime">2024-01-02T00:00:00</Data>', raw_xml)
        self.assertIn('ss:Type="DateTime">2024-01-04</Data>', raw_xml)
        self.assertEqual(raw_xml.count(">footer<"), 2)

        reloaded = read_table(
            xls_path,
            sheet="TaxSheet",
            header_rows=2,
            name_row=2,
            names_mode="row",
            footer_rows=2,
            cache=False,
            verbose=False,
        )
        self.assertEqual(list(reloaded.columns), ["i64", "f32", "b", "na_col", "dt"])
        self.assertEqual(len(reloaded), 3)
        self.assertEqual(int(reloaded["i64"].iloc[2]), 3)
        self.assertTrue(pd.isna(reloaded["f32"].iloc[1]))
        self.assertTrue(bool(reloaded["b"].iloc[0]))
        self.assertTrue(pd.isna(reloaded["na_col"].iloc[1]))
        self.assertTrue(pd.isna(reloaded["dt"].iloc[1]))

    def _run_l2_and_mc_with_meta(
        self,
        *,
        case_name: str,
        filename: str,
        build_input_fn: Any,
        meta_doc: dict | None,
        read_call_expr: str,
        final_rows: int,
        mc_reps: int = 50,
    ) -> tuple[dict, dict]:
        import hashlib

        case_dir = self.root / case_name
        inputs_d = case_dir / "inputs"
        outputs_d = case_dir / "outputs"
        work_d = case_dir / "work"
        inputs_d.mkdir(parents=True)
        outputs_d.mkdir()
        work_d.mkdir()

        data_path = inputs_d / filename
        build_input_fn(data_path)
        if meta_doc is not None:
            meta_dir = inputs_d / ".ks-meta"
            meta_dir.mkdir(parents=True, exist_ok=True)
            doc = dict(meta_doc)
            doc["sha256"] = hashlib.sha256(data_path.read_bytes()).hexdigest()
            doc["size"] = data_path.stat().st_size
            (meta_dir / f"{filename}.read.json").write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")

        os.chmod(data_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda p=data_path: os.chmod(p, 0o644) if p.exists() else None)

        flow_path = outputs_d / "sample_flow.json"
        flow_path.write_text(json.dumps({"finalRows": final_rows}), encoding="utf-8")

        entry = outputs_d / "run_case.py"
        entry.write_text(
            "import numpy as np, pandas as pd\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.tables import read_table\n"
            "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
            f"data_file = Path(__file__).resolve().parent.parent / 'inputs' / {filename!r}\n"
            f"df = {read_call_expr}\n"
            "x_arr = df['x'].to_numpy(dtype=float)\n"
            "y_arr = df['y'].to_numpy(dtype=float)\n"
            "mx, my = float(np.mean(x_arr)), float(np.mean(y_arr))\n"
            "slope = float(np.sum((x_arr - mx) * (y_arr - my)) / (np.sum((x_arr - mx) ** 2) + 1e-12))\n"
            "resid = y_arr - (my - slope * mx + slope * x_arr)\n"
            "se = float(np.sqrt(np.sum(resid ** 2) / max(1, len(x_arr) - 2) / (np.sum((x_arr - mx) ** 2) + 1e-12)))\n"
            "sm_chk = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name='ok')\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'res.json',\n"
            "    terms=['x'], estimates=[slope], std_errors=[max(se, 1e-4)],\n"
            "    ci_lower=[slope - 0.5], ci_upper=[slope + 0.5],\n"
            "    nobs=len(df), converged=True, library='statsmodels', method='CustomOLS',\n"
            "    estimand='ATE', dependent='y', extra={'smoke_check': sm_chk},\n"
            ")\n",
            encoding="utf-8",
        )
        src_env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        proc = subprocess.run([sys.executable, str(entry)], cwd=str(outputs_d), env=src_env, check=False, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, msg=f"{case_name} initial run failed: {proc.stderr}")

        req_base = {
            "mainResultPath": str(outputs_d / "res.json"),
            "sampleFlowPath": str(flow_path),
            "entrypointPath": str(entry),
            "supportPaths": [],
            "inputsDir": str(inputs_d),
            "outputsDir": str(outputs_d),
            "workDir": str(work_d),
            "primaryInputPath": str(data_path),
        }
        l2 = assess_l2(req_base)
        mc = run_l3_mc({**req_base, "reps": mc_reps})
        return l2, mc

    def test_all_8_formats_with_ks_meta_for_assess_l2_and_run_l3_mc(self) -> None:
        import openpyxl
        import pandas as pd
        import pyreadstat
        from killstata_econometrics_engine.credibility_checks import _write_spreadsheetml

        n = 40
        xs = [(i - 20) / 5.0 for i in range(n)]
        ys = [1.0 + 2.0 * xv + (0.05 if i % 2 == 0 else -0.05) for i, xv in enumerate(xs)]

        # 1a. .xlsx single header + merged body cell
        def build_xlsx_single(p: Path) -> None:
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "DataSheet"
            ws.append(["label", "x", "y"])
            for i in range(n):
                ws.append([f"row_{i}", xs[i], ys[i]])
            ws.merge_cells("A2:A3")
            ws2 = wb.create_sheet("Meta")
            ws2.append(["info"])
            ws2.append(["keep_me"])
            wb.save(p)
            wb.close()

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_xlsx_single",
            filename="single.xlsx",
            build_input_fn=build_xlsx_single,
            meta_doc={"sheet": "DataSheet", "headerRows": 1, "nameRow": 1, "namesMode": "row", "footerRows": 0, "confirmedBy": "user"},
            read_call_expr="read_table(data_file, sheet='DataSheet', header_rows=1, cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        # 1b. .xlsx multi-header (headerRows=2, nameRow=1, namesMode="combine", footerRows=1)
        def build_xlsx_multi(p: Path) -> None:
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "Panel"
            ws.append(["grp", "x", "y"])
            ws.append(["", "", ""])
            for i in range(n):
                ws.append([f"g{i % 4}", xs[i], ys[i]])
            ws.append(["Note: source"])
            wb.save(p)
            wb.close()

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_xlsx_multi",
            filename="multi_hdr.xlsx",
            build_input_fn=build_xlsx_multi,
            meta_doc={"sheet": "Panel", "headerRows": 2, "nameRow": 1, "namesMode": "combine", "footerRows": 1, "confirmedBy": "user"},
            read_call_expr="read_table(data_file, sheet='Panel', header_rows=2, name_row=1, names_mode='combine', footer_rows=1, cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        # 1c. .xlsx headerRows=0 (no header row; col_1, col_2, col_3)
        def build_xlsx_nohdr(p: Path) -> None:
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "Raw"
            for i in range(n):
                ws.append([i, xs[i], ys[i]])
            wb.save(p)
            wb.close()

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_xlsx_hdr0",
            filename="nohdr.xlsx",
            build_input_fn=build_xlsx_nohdr,
            meta_doc={"sheet": "Raw", "headerRows": 0, "nameRow": None, "namesMode": None, "footerRows": 0, "confirmedBy": "user"},
            read_call_expr="read_table(data_file, sheet='Raw', header_rows=0, cache=False, verbose=False).rename(columns={'col_2': 'x', 'col_3': 'y'})",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        # 2. .csv (GBK + ';' delimiter) & .tsv (GBK)
        def build_csv_semi_gbk(p: Path) -> None:
            df = pd.DataFrame({"城市": [f"城市{i}" for i in range(n)], "x": xs, "y": ys})
            df.to_csv(p, index=False, sep=";", encoding="gbk")

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_csv_semi_gbk",
            filename="semi_gbk.csv",
            build_input_fn=build_csv_semi_gbk,
            meta_doc={"encoding": "gbk", "confirmedBy": "user"},
            read_call_expr="read_table(data_file, encoding='gbk', cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        def build_tsv_gbk(p: Path) -> None:
            df = pd.DataFrame({"城市": [f"省{i}" for i in range(n)], "x": xs, "y": ys})
            df.to_csv(p, index=False, sep="\t", encoding="gbk")

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_tsv_gbk",
            filename="tab_gbk.tsv",
            build_input_fn=build_tsv_gbk,
            meta_doc={"encoding": "gbk", "confirmedBy": "user"},
            read_call_expr="read_table(data_file, encoding='gbk', cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        # 3. Stata 114 GBK .dta with Chinese filter + .ks-meta "encoding": "gbk"
        def build_dta_v114_gbk(p: Path) -> None:
            df = pd.DataFrame({
                "city": ["北京" if i % 2 == 0 else "上海" for i in range(n)],
                "x": xs,
                "y": ys,
            })
            pyreadstat.write_dta(df, str(p), version=12, column_labels=["城市", "自变量", "因变量"])
            raw_bytes = p.read_bytes()
            for txt in ("北京", "上海", "城市", "自变量", "因变量"):
                u8 = txt.encode("utf-8")
                gb = txt.encode("gbk")
                if len(gb) <= len(u8) and u8 in raw_bytes:
                    raw_bytes = raw_bytes.replace(u8, gb.ljust(len(u8), b"\x00"))
            p.write_bytes(raw_bytes)

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_dta_v114_gbk",
            filename="v114_gbk.dta",
            build_input_fn=build_dta_v114_gbk,
            meta_doc={"encoding": "gbk", "confirmedBy": "user"},
            read_call_expr="read_table(data_file, cache=False, verbose=False).loc[lambda d: d['city'].isin(['北京', '上海'])]",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        # 4. Multi-header .xls with explicit header_rows=2, name_row=2, names_mode='row', footer_rows=1
        def build_xls_multi(p: Path) -> None:
            df = pd.DataFrame({"city": [f"c{i}" for i in range(n)], "x": xs, "y": ys})
            _write_spreadsheetml(df, p, sheet_name="绿色税收", header_rows=2, name_row=2, footer_rows=1)

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_xls_multi",
            filename="green_tax.xls",
            build_input_fn=build_xls_multi,
            meta_doc={"sheet": "绿色税收", "headerRows": 2, "nameRow": 2, "namesMode": "row", "footerRows": 1, "confirmedBy": "user"},
            read_call_expr="read_table(data_file, sheet='绿色税收', header_rows=2, name_row=2, names_mode='row', footer_rows=1, cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        # 5. .sav ($FL2) & .zsav ($FL3) with .ks-meta
        def build_sav(p: Path) -> None:
            df = pd.DataFrame({"region": ["东" if i % 2 == 0 else "西" for i in range(n)], "x": xs, "y": ys})
            pyreadstat.write_sav(df, str(p), compress=False)
            self.assertTrue(p.read_bytes().startswith(b"$FL2"))

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_sav",
            filename="survey.sav",
            build_input_fn=build_sav,
            meta_doc={"encoding": "gbk", "confirmedBy": "user"},
            read_call_expr="read_table(data_file, cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        def build_zsav(p: Path) -> None:
            df = pd.DataFrame({"region": ["南" if i % 2 == 0 else "北" for i in range(n)], "x": xs, "y": ys})
            pyreadstat.write_sav(df, str(p), compress=True)
            self.assertTrue(p.read_bytes().startswith(b"$FL3"))

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_zsav",
            filename="survey.zsav",
            build_input_fn=build_zsav,
            meta_doc={"encoding": "utf-8", "confirmedBy": "user"},
            read_call_expr="read_table(data_file, cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

        # 6. .parquet with .ks-meta
        def build_parquet(p: Path) -> None:
            df = pd.DataFrame({"id": list(range(n)), "x": xs, "y": ys})
            df.to_parquet(p, index=False)

        l2, mc = self._run_l2_and_mc_with_meta(
            case_name="fmt_parquet",
            filename="panel.parquet",
            build_input_fn=build_parquet,
            meta_doc={"confirmedBy": "user"},
            read_call_expr="read_table(data_file, cache=False, verbose=False)",
            final_rows=n,
        )
        self.assertTrue(l2["rowPermutationPassed"], msg=l2)
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)

    def test_write_table_like_syncs_ks_meta_without_clobbering(self) -> None:
        import hashlib
        import openpyxl
        import pandas as pd
        from killstata_econometrics_engine.credibility_checks import _write_table_like
        from killstata_econometrics_engine.tables import read_table

        d = self.root / "sync_meta_unit"
        meta_dir = d / ".ks-meta"
        meta_dir.mkdir(parents=True)
        df = pd.DataFrame({"a": [1, 2, 3], "b": ["甲", "乙", "丙"]})

        # 1) .xlsx keeps other sheets and preserves headerRows=2, nameRow=2, namesMode='row', footerRows=1
        xlsx_p = d / "keep.xlsx"
        wb = openpyxl.Workbook()
        ws_m = wb.active
        ws_m.title = "Other"
        ws_m.append(["keep"])
        ws_d = wb.create_sheet("Main")
        ws_d.append(["title"])
        ws_d.append(["a", "b"])
        ws_d.append([1, "甲"])
        ws_d.append(["foot"])
        wb.save(xlsx_p)
        wb.close()
        xlsx_meta_p = meta_dir / "keep.xlsx.read.json"
        xlsx_meta_p.write_text(
            json.dumps({
                "sheet": "Main",
                "headerRows": 2,
                "nameRow": 2,
                "namesMode": "row",
                "footerRows": 1,
                "sha256": "stale",
                "confirmedBy": "user",
            }),
            encoding="utf-8",
        )
        _write_table_like(df, xlsx_p)
        xlsx_meta = json.loads(xlsx_meta_p.read_text(encoding="utf-8"))
        self.assertEqual(xlsx_meta["sha256"], hashlib.sha256(xlsx_p.read_bytes()).hexdigest())
        self.assertEqual(xlsx_meta["headerRows"], 2)
        self.assertEqual(xlsx_meta["nameRow"], 2)
        self.assertEqual(xlsx_meta["namesMode"], "row")
        self.assertEqual(xlsx_meta["footerRows"], 1)
        self.assertNotIn("encoding", xlsx_meta)
        wb_chk = openpyxl.load_workbook(xlsx_p, read_only=True)
        self.assertIn("Other", wb_chk.sheetnames)
        wb_chk.close()
        re_xlsx = read_table(xlsx_p, sheet="Main", header_rows=2, name_row=2, names_mode="row", footer_rows=1, cache=False, verbose=False)
        self.assertEqual(len(re_xlsx), 3)

        # 2) .dta & .zsav: updates encoding -> utf-8 ONLY when encoding was already non-empty
        for fname, initial_enc in (("with_enc.dta", "gbk"), ("no_enc.dta", None), ("comp.zsav", "gbk")):
            p = d / fname
            mp = meta_dir / f"{fname}.read.json"
            base_meta = {"sha256": "stale", "confirmedBy": "user"}
            if initial_enc is not None:
                base_meta["encoding"] = initial_enc
            mp.write_text(json.dumps(base_meta), encoding="utf-8")
            _write_table_like(df, p)
            m_after = json.loads(mp.read_text(encoding="utf-8"))
            self.assertEqual(m_after["sha256"], hashlib.sha256(p.read_bytes()).hexdigest())
            if initial_enc is not None:
                self.assertEqual(m_after["encoding"], "utf-8")
            else:
                self.assertNotIn("encoding", m_after)
            if fname.endswith(".zsav"):
                self.assertTrue(p.read_bytes().startswith(b"$FL3"))
            re_tbl = read_table(p, cache=False, verbose=False)
            self.assertEqual(list(re_tbl["b"]), ["甲", "乙", "丙"])

    def _run_panel_mc_case(
        self,
        *,
        case_name: str,
        filename: str,
        build_fn: Any,
        script_body: str,
        flow_doc: dict | None = None,
        extra_req: dict | None = None,
        meta_doc: dict | None = None,
        reps: int = 50,
    ) -> dict:
        import hashlib

        case_dir = self.root / case_name
        inputs_d = case_dir / "inputs"
        outputs_d = case_dir / "outputs"
        work_d = case_dir / "work"
        inputs_d.mkdir(parents=True)
        outputs_d.mkdir()
        work_d.mkdir()

        data_path = inputs_d / filename
        build_fn(data_path)
        if meta_doc is not None:
            meta_dir = inputs_d / ".ks-meta"
            meta_dir.mkdir(parents=True, exist_ok=True)
            doc = dict(meta_doc)
            doc["sha256"] = hashlib.sha256(data_path.read_bytes()).hexdigest()
            doc["size"] = data_path.stat().st_size
            (meta_dir / f"{filename}.read.json").write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")

        os.chmod(data_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        self.addCleanup(lambda p=data_path: os.chmod(p, 0o644) if p.exists() else None)

        flow_path = outputs_d / "sample_flow.json"
        if flow_doc is not None:
            flow_path.write_text(json.dumps(flow_doc, ensure_ascii=False), encoding="utf-8")

        entry = outputs_d / "panel_est.py"
        entry.write_text(script_body, encoding="utf-8")
        src_env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}
        proc = subprocess.run([sys.executable, str(entry)], cwd=str(outputs_d), env=src_env, check=False, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, msg=f"{case_name} initial run failed: {proc.stderr}")

        req: dict[str, Any] = {
            "mainResultPath": str(outputs_d / "panel_res.json"),
            "entrypointPath": str(entry),
            "supportPaths": [],
            "inputsDir": str(inputs_d),
            "outputsDir": str(outputs_d),
            "workDir": str(work_d),
            "primaryInputPath": str(data_path),
            "reps": reps,
        }
        if flow_doc is not None:
            req["sampleFlowPath"] = str(flow_path)
        if extra_req:
            req.update(extra_req)
        return run_l3_mc(req)

    def test_l3_mc_panel_twfe_numeric_ids_zero_duplicate_key_collision(self) -> None:
        # 严格校验 (firm_id, year) 唯一键的双向固定效应面板脚本：若按行 i.i.d. 自举必撞键报 ValueError
        def build_csv(p: Path) -> None:
            lines = ["firm_id,year,x,y"]
            for firm in range(1, 21):
                fe_i = (firm % 5) * 0.7
                for yr in range(2016, 2021):
                    fe_t = (yr - 2016) * 0.4
                    xv = ((firm * 3 + yr * 7) % 11) / 3.0
                    yv = 1.0 + fe_i + fe_t + 2.0 * xv + (0.04 if (firm + yr) % 2 == 0 else -0.04)
                    lines.append(f"{firm},{yr},{xv:.4f},{yv:.4f}")
            p.write_text("\n".join(lines) + "\n", encoding="utf-8")

        script = (
            "import numpy as np, pandas as pd\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.tables import read_table\n"
            "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
            "df = read_table(Path(__file__).resolve().parent.parent / 'inputs' / 'panel.csv', cache=False, verbose=False)\n"
            "if df.duplicated(['firm_id', 'year']).any():\n"
            "    raise ValueError('Duplicate (firm_id, year) panel index!')\n"
            "# 双向去均值（精确等价平衡面板 TWFE）\n"
            "x_dm = df['x'] - df.groupby('firm_id')['x'].transform('mean') - df.groupby('year')['x'].transform('mean') + df['x'].mean()\n"
            "y_dm = df['y'] - df.groupby('firm_id')['y'].transform('mean') - df.groupby('year')['y'].transform('mean') + df['y'].mean()\n"
            "xv = x_dm.to_numpy(dtype=float)\n"
            "yv = y_dm.to_numpy(dtype=float)\n"
            "beta = float(np.dot(xv, yv) / np.dot(xv, xv))\n"
            "sm = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.0, 0.05, 100), truth=2.0, name='ok')\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'panel_res.json',\n"
            "    terms=['x'], estimates=[beta], std_errors=[0.05],\n"
            "    ci_lower=[beta - 0.1], ci_upper=[beta + 0.1],\n"
            "    nobs=len(df), converged=True, library='handwritten', method='PanelTWFE',\n"
            "    estimand='ATT', dependent='y', fixed_effects=['firm_id', 'year'],\n"
            "    clusters={'variables': ['firm_id'], 'counts': {'firm_id': int(df['firm_id'].nunique())}, 'note': None},\n"
            "    extra={'smoke_check': sm},\n"
            ")\n"
        )
        mc = self._run_panel_mc_case(
            case_name="l3_panel_twfe_num",
            filename="panel.csv",
            build_fn=build_csv,
            script_body=script,
            flow_doc={"finalRows": 100, "keyCheck": {"key": ["firm_id", "year"], "duplicated_rows": 0, "null_key_rows": 0}},
        )
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)
        self.assertEqual(mc["convergedRate"], 1.0, msg=mc)
        self.assertEqual(mc["resamplingMode"], "cluster_block", msg=mc)
        self.assertEqual(mc["clusterColumn"], "firm_id", msg=mc)
        self.assertAlmostEqual(mc["meanEstimate"], 2.0, delta=0.1)

    def test_l3_mc_nested_cluster_province_rewrites_nested_firm_id(self) -> None:
        # 嵌套聚类（province 聚类 + firm_id & year 固定效应）：重复抽到同一省时，firm_id 必须同步重写不撞键
        def build_csv(p: Path) -> None:
            lines = ["province,firm_id,year,x,y"]
            for prov in range(1, 9):
                for f_local in range(1, 4):
                    firm = prov * 100 + f_local
                    for yr in range(2018, 2022):
                        xv = ((firm + yr * 5) % 9) / 2.5
                        yv = 0.5 + 0.3 * prov + 0.2 * f_local + 1.8 * xv + (0.03 if (firm + yr) % 2 == 0 else -0.03)
                        lines.append(f"P{prov:02d},{firm},{yr},{xv:.4f},{yv:.4f}")
            p.write_text("\n".join(lines) + "\n", encoding="utf-8")

        script = (
            "import numpy as np, pandas as pd\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.tables import read_table\n"
            "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
            "df = read_table(Path(__file__).resolve().parent.parent / 'inputs' / 'nested.csv', cache=False, verbose=False)\n"
            "if df.duplicated(['firm_id', 'year']).any():\n"
            "    raise ValueError('Nested firm_id collided on duplicate province draw!')\n"
            "if int(df.groupby('firm_id')['province'].nunique().max()) != 1:\n"
            "    raise ValueError('Firm spans multiple provinces!')\n"
            "x_dm = df['x'] - df.groupby('firm_id')['x'].transform('mean') - df.groupby('year')['x'].transform('mean') + df['x'].mean()\n"
            "y_dm = df['y'] - df.groupby('firm_id')['y'].transform('mean') - df.groupby('year')['y'].transform('mean') + df['y'].mean()\n"
            "xv, yv = x_dm.to_numpy(dtype=float), y_dm.to_numpy(dtype=float)\n"
            "beta = float(np.dot(xv, yv) / np.dot(xv, xv))\n"
            "sm = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(1.8, 0.05, 100), truth=1.8, name='ok')\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'panel_res.json',\n"
            "    terms=['x'], estimates=[beta], std_errors=[0.05],\n"
            "    ci_lower=[beta - 0.1], ci_upper=[beta + 0.1],\n"
            "    nobs=len(df), converged=True, library='handwritten', method='NestedTWFE',\n"
            "    estimand='ATT', dependent='y', fixed_effects=['firm_id', 'year'],\n"
            "    extra={'smoke_check': sm},\n"
            ")\n"
        )
        mc = self._run_panel_mc_case(
            case_name="l3_nested_province",
            filename="nested.csv",
            build_fn=build_csv,
            script_body=script,
            extra_req={"clusterColumns": ["province"], "fixedEffects": ["firm_id", "year"]},
        )
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)
        self.assertEqual(mc["convergedRate"], 1.0, msg=mc)
        self.assertEqual(mc["resamplingMode"], "cluster_block", msg=mc)
        self.assertEqual(mc["clusterColumn"], "province", msg=mc)
        self.assertAlmostEqual(mc["meanEstimate"], 1.8, delta=0.1)

    def test_l3_mc_leading_zero_string_entity_ids_preserved(self) -> None:
        # 前导零股票代码字符串实体 ID（"001", "002", ...）：重复抽中后缀重写且原值保留前导零
        def build_csv(p: Path) -> None:
            lines = ["stkcd,year,x,y"]
            for i in range(1, 16):
                code = f"{i:03d}"
                for yr in range(2019, 2023):
                    xv = ((i * 5 + yr * 3) % 7) / 2.0
                    yv = 0.8 + 0.2 * i + 2.5 * xv + (0.02 if (i + yr) % 2 == 0 else -0.02)
                    lines.append(f"{code},{yr},{xv:.4f},{yv:.4f}")
            p.write_text("\n".join(lines) + "\n", encoding="utf-8")

        script = (
            "import numpy as np, pandas as pd\n"
            "from pathlib import Path\n"
            "from killstata_econometrics_engine.tables import read_table\n"
            "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
            "df = read_table(Path(__file__).resolve().parent.parent / 'inputs' / 'stk.csv', cache=False, verbose=False)\n"
            "assert str(df['stkcd'].dtype) == 'string', df['stkcd'].dtype\n"
            "assert any(s.startswith('00') for s in df['stkcd'].tolist()), df['stkcd'].head().tolist()\n"
            "if df.duplicated(['stkcd', 'year']).any():\n"
            "    raise ValueError('Duplicate (stkcd, year)!')\n"
            "x_dm = df['x'] - df.groupby('stkcd')['x'].transform('mean')\n"
            "y_dm = df['y'] - df.groupby('stkcd')['y'].transform('mean')\n"
            "xv, yv = x_dm.to_numpy(dtype=float), y_dm.to_numpy(dtype=float)\n"
            "beta = float(np.dot(xv, yv) / np.dot(xv, xv))\n"
            "sm = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(2.5, 0.05, 100), truth=2.5, name='ok')\n"
            "save_structured_result(\n"
            "    Path(__file__).resolve().parent / 'panel_res.json',\n"
            "    terms=['x'], estimates=[beta], std_errors=[0.05],\n"
            "    ci_lower=[beta - 0.1], ci_upper=[beta + 0.1],\n"
            "    nobs=len(df), converged=True, library='handwritten', method='StkFE',\n"
            "    estimand='ATT', dependent='y', fixed_effects=['stkcd', 'year'],\n"
            "    extra={'smoke_check': sm},\n"
            ")\n"
        )
        mc = self._run_panel_mc_case(
            case_name="l3_leading_zero_stk",
            filename="stk.csv",
            build_fn=build_csv,
            script_body=script,
        )
        self.assertEqual(mc["mcStatus"], "passed", msg=mc)
        self.assertEqual(mc["convergedRate"], 1.0, msg=mc)
        self.assertEqual(mc["resamplingMode"], "cluster_block", msg=mc)
        self.assertEqual(mc["clusterColumn"], "stkcd", msg=mc)
        self.assertAlmostEqual(mc["meanEstimate"], 2.5, delta=0.1)

    def test_l3_mc_dataframe_panel_xlsx_and_parquet(self) -> None:
        import openpyxl
        import pandas as pd

        rows_data = []
        for firm in range(1, 16):
            for yr in range(2018, 2022):
                xv = ((firm * 7 + yr * 3) % 10) / 3.0
                yv = 1.2 + 0.4 * firm + 1.6 * xv + (0.03 if (firm + yr) % 2 == 0 else -0.03)
                rows_data.append({"firm_id": f"F{firm:03d}", "year": yr, "x": xv, "y": yv})
        base_df = pd.DataFrame(rows_data)

        def build_parquet(p: Path) -> None:
            base_df.to_parquet(p, index=False)

        def build_xlsx(p: Path) -> None:
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "Panel"
            ws.append(["firm_id", "year", "x", "y"])
            for r in rows_data:
                ws.append([r["firm_id"], r["year"], r["x"], r["y"]])
            wb.save(p)
            wb.close()

        for case_name, fname, build_fn, read_expr, meta_doc in (
            (
                "l3_df_parquet",
                "panel.parquet",
                build_parquet,
                "read_table(Path(__file__).resolve().parent.parent / 'inputs' / 'panel.parquet', cache=False, verbose=False)",
                None,
            ),
            (
                "l3_df_xlsx",
                "panel.xlsx",
                build_xlsx,
                "read_table(Path(__file__).resolve().parent.parent / 'inputs' / 'panel.xlsx', sheet='Panel', header_rows=1, cache=False, verbose=False)",
                {"sheet": "Panel", "headerRows": 1, "nameRow": 1, "namesMode": "row", "footerRows": 0, "confirmedBy": "user"},
            ),
        ):
            with self.subTest(case=case_name):
                script = (
                    "import numpy as np, pandas as pd\n"
                    "from pathlib import Path\n"
                    "from killstata_econometrics_engine.tables import read_table\n"
                    "from killstata_econometrics_engine.research import save_structured_result, smoke_check\n"
                    f"df = {read_expr}\n"
                    "if df.duplicated(['firm_id', 'year']).any():\n"
                    "    raise ValueError('Duplicate (firm_id, year) in DF panel!')\n"
                    "x_dm = df['x'] - df.groupby('firm_id')['x'].transform('mean')\n"
                    "y_dm = df['y'] - df.groupby('firm_id')['y'].transform('mean')\n"
                    "xv, yv = x_dm.to_numpy(dtype=float), y_dm.to_numpy(dtype=float)\n"
                    "beta = float(np.dot(xv, yv) / np.dot(xv, xv))\n"
                    "sm = smoke_check(lambda arr: float(arr.mean()), lambda rng: rng.normal(1.6, 0.05, 100), truth=1.6, name='ok')\n"
                    "save_structured_result(\n"
                    "    Path(__file__).resolve().parent / 'panel_res.json',\n"
                    "    terms=['x'], estimates=[beta], std_errors=[0.05],\n"
                    "    ci_lower=[beta - 0.1], ci_upper=[beta + 0.1],\n"
                    "    nobs=len(df), converged=True, library='handwritten', method='DfPanelFE',\n"
                    "    estimand='ATT', dependent='y', extra={'smoke_check': sm},\n"
                    ")\n"
                )
                mc = self._run_panel_mc_case(
                    case_name=case_name,
                    filename=fname,
                    build_fn=build_fn,
                    script_body=script,
                    flow_doc={"finalRows": len(rows_data), "keyCheck": {"key": ["firm_id", "year"], "duplicated_rows": 0, "null_key_rows": 0}},
                    meta_doc=meta_doc,
                )
                self.assertEqual(mc["mcStatus"], "passed", msg=mc)
                self.assertEqual(mc["convergedRate"], 1.0, msg=mc)
                self.assertEqual(mc["resamplingMode"], "cluster_block", msg=mc)
                self.assertEqual(mc["clusterColumn"], "firm_id", msg=mc)
                self.assertAlmostEqual(mc["meanEstimate"], 1.6, delta=0.1)

    def test_l3_panel_plan_unit_categorical_overflow_and_cross_section_guards(self) -> None:
        import random
        import pandas as pd
        from killstata_econometrics_engine.credibility_l3_panel import (
            build_df_block_plan,
            sample_df_block,
        )

        # 1) CategoricalDtype 重写不抛 TypeError，且 (entity, year) 绝不撞键
        cat_df = pd.DataFrame({
            "firm_id": pd.Categorical(["001", "001", "002", "002", "003", "003"]),
            "year": [2020, 2021, 2020, 2021, 2020, 2021],
            "x": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
        })
        plan = build_df_block_plan(cat_df, {"fixed_effects": ["firm_id", "year"]}, None, {})
        self.assertIsNotNone(plan)
        assert plan is not None
        self.assertEqual(plan["blockCol"], "firm_id")
        for seed in range(20):
            boot = sample_df_block(cat_df, plan, random.Random(seed))
            self.assertFalse(boot.duplicated(["firm_id", "year"]).any())
            self.assertNotIsInstance(boot["firm_id"].dtype, pd.CategoricalDtype)

        # 2) 数值 ID 跨度超过 2**52 安全降级稠密编码且绝不撞键
        huge_df = pd.DataFrame({
            "firm_id": [1, 1, 2**51, 2**51, 2**51 + 1, 2**51 + 1],
            "year": [2020, 2021, 2020, 2021, 2020, 2021],
            "x": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
        })
        huge_plan = build_df_block_plan(huge_df, {"fixed_effects": ["firm_id", "year"]}, None, {})
        self.assertIsNotNone(huge_plan)
        assert huge_plan is not None
        for seed in range(20):
            boot = sample_df_block(huge_df, huge_plan, random.Random(seed))
            self.assertFalse(boot.duplicated(["firm_id", "year"]).any())
            self.assertLessEqual(int(boot["firm_id"].max()), 2**52)

        # 3) 可空 Int64 与 Float64 整数 ID（含 pd.NA 缺失行）重写保持原可空 dtype 且不撞键
        masked_df = pd.DataFrame({
            "firm_id": pd.Series([10, 10, 20, 20, 30, 30, pd.NA], dtype="Int64"),
            "alt_id": pd.Series([1.0, 1.0, 2.0, 2.0, 3.0, 3.0, pd.NA], dtype="Float64"),
            "year": [2020, 2021, 2020, 2021, 2020, 2021, 2020],
            "x": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0],
        })
        m_plan = build_df_block_plan(masked_df, {"clusters": {"variables": ["firm_id"]}, "fixed_effects": ["alt_id", "year"]}, None, {})
        self.assertIsNotNone(m_plan)
        assert m_plan is not None
        for seed in range(20):
            boot = sample_df_block(masked_df, m_plan, random.Random(seed))
            self.assertEqual(str(boot["firm_id"].dtype), "Int64")
            self.assertEqual(str(boot["alt_id"].dtype), "Float64")
            non_na = boot.dropna(subset=["firm_id"])
            self.assertFalse(non_na.duplicated(["firm_id", "year"]).any())
            self.assertFalse(non_na.duplicated(["alt_id", "year"]).any())

        # 4) 时间列（含 fyear/accper/wave）与纯横截面、匿名占位符、2x2 DID（treat/post 或 card==2）均回退 i.i.d.
        xs_df = pd.DataFrame({"id": [1, 2, 3, 4], "year": [2020, 2020, 2021, 2021], "x": [1.0, 2.0, 3.0, 4.0]})
        self.assertIsNone(
            build_df_block_plan(
                xs_df,
                {"clusters": {"variables": ["(entity)", "year"]}, "fixed_effects": ["id", "year"]},
                {"keyCheck": {"key": ["id"]}},
                {},
            )
        )
        did2x2_df = pd.DataFrame({
            "treat": [0, 0, 1, 1] * 4,
            "post": [0, 1, 0, 1] * 4,
            "prov2": ["NJ", "NJ", "PA", "PA"] * 4,
            "y": [float(i) for i in range(16)],
        })
        self.assertIsNone(build_df_block_plan(did2x2_df, {"fixed_effects": ["treat", "post"]}, None, {}))
        self.assertIsNone(build_df_block_plan(did2x2_df, {"clusters": {"variables": ["prov2"]}}, None, {}))

        # 5) 更粗粒度非嵌套 FE（firm 聚类 + industry FE）与 Compustat fyear 时间列绝不被误重写
        coarser_df = pd.DataFrame({
            "firm_id": [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6],
            "industry": ["A", "A", "A", "A", "B", "B", "B", "B", "C", "C", "C", "C"],
            "fyear": [2020, 2021] * 6,
            "x": [float(i) for i in range(12)],
        })
        c_plan = build_df_block_plan(
            coarser_df,
            {"clusters": {"variables": ["firm_id"]}, "fixed_effects": ["industry", "fyear"]},
            None,
            {},
        )
        self.assertIsNotNone(c_plan)
        assert c_plan is not None
        self.assertEqual([r["col"] for r in c_plan["rewrites"]], ["firm_id"])
        for seed in range(15):
            boot = sample_df_block(coarser_df, c_plan, random.Random(seed))
            self.assertTrue(set(boot["industry"].unique()).issubset({"A", "B", "C"}))
            self.assertTrue(set(boot["fyear"].unique()).issubset({2020, 2021}))

        # 6) 全范围 int64（含 -2**63 与 2**63-1）与 uint64（> 2**63-1）零 OverflowError 崩溃
        extreme_df = pd.DataFrame({
            "firm_id": pd.Series([-(2**63), -(2**63), 2**63 - 1, 2**63 - 1, 0, 0], dtype="int64"),
            "year": [2020, 2021, 2020, 2021, 2020, 2021],
            "x": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
        })
        ex_plan = build_df_block_plan(extreme_df, {"fixed_effects": ["firm_id", "year"]}, None, {})
        self.assertIsNotNone(ex_plan)
        assert ex_plan is not None
        for seed in range(15):
            boot = sample_df_block(extreme_df, ex_plan, random.Random(seed))
            self.assertEqual(str(boot["firm_id"].dtype), "int64")
            self.assertFalse(boot.duplicated(["firm_id", "year"]).any())

        uint_df = pd.DataFrame({
            "firm_id": pd.Series([1, 1, 2**63 + 5, 2**63 + 5, 2**64 - 1, 2**64 - 1], dtype="uint64"),
            "year": [2020, 2021, 2020, 2021, 2020, 2021],
            "x": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
        })
        u_plan = build_df_block_plan(uint_df, {"fixed_effects": ["firm_id", "year"]}, None, {})
        self.assertIsNotNone(u_plan)
        assert u_plan is not None
        for seed in range(15):
            boot = sample_df_block(uint_df, u_plan, random.Random(seed))
            self.assertEqual(str(boot["firm_id"].dtype), "uint64")
            self.assertFalse(boot.duplicated(["firm_id", "year"]).any())

        # 7) CSV 混写 "1" 与 "2.0" 整数实体 ID 保持 float_int 数值重写而非退化为字符串
        from killstata_econometrics_engine.credibility_l3_panel import build_csv_block_plan, sample_csv_block

        csv_rows = [["1", "2020", "1.0"], ["1", "2021", "2.0"], ["2.0", "2020", "3.0"], ["2.0", "2021", "4.0"], ["3", "2020", "5.0"], ["3", "2021", "6.0"]]
        csv_plan = build_csv_block_plan([["firm_id", "year", "y"]], csv_rows, {}, {"fixed_effects": ["firm_id", "year"]}, None, {})
        self.assertIsNotNone(csv_plan)
        assert csv_plan is not None
        self.assertEqual(csv_plan["rewrites"][0]["kind"], "float_int")
        boot_csv = sample_csv_block(csv_rows, csv_plan, random.Random(7))
        for row in boot_csv:
            self.assertNotIn("__b", row[0])
            float(row[0])


if __name__ == "__main__":
    unittest.main()
