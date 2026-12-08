"""一键实证规格曲线（spec_curve.py）单元测试：已知 DGP 恢复、安全拦截与 SHA-256 确定性。"""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.spec_curve import run_spec_curve


class TestSpecCurve(unittest.TestCase):
    def _make_dgp_csv(self, tmp: Path) -> Path:
        rng = np.random.default_rng(20261208)
        rows = []
        firm_fe = rng.normal(0.0, 2.0, size=40)
        year_fe = rng.normal(0.0, 1.0, size=8)
        true_beta = 2.5
        for fid in range(40):
            region = "east" if fid < 20 else "west"
            for t in range(8):
                treat = float(rng.normal(0.0, 1.0))
                ctrl = float(rng.normal(0.0, 1.0))
                eps = float(rng.normal(0.0, 0.4))
                y = 1.0 + true_beta * treat + 0.8 * ctrl + firm_fe[fid] + year_fe[t] + eps
                rows.append({
                    "firm": f"F{fid:02d}",
                    "year": 2015 + t,
                    "region": region,
                    "y": y,
                    "treat": treat,
                    "ctrl": ctrl,
                })
        path = tmp / "dgp_panel.csv"
        pd.DataFrame(rows).to_csv(path, index=False)
        return path

    def test_known_dgp_recovery_and_schema(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            csv_path = self._make_dgp_csv(Path(td))
            res = run_spec_curve(
                csv_path,
                y="y",
                treatment="treat",
                controls=["ctrl"],
                fe_sets=[["firm", "year"], ["firm"], []],
                cluster_vars=["firm", None],
                winsor_levels=[0.0, 0.01],
                subsamples=[
                    None,
                    {"label": "2017后", "column": "year", "op": ">=", "value": 2017},
                ],
                estimators=["feols"],
            )
            self.assertEqual(res["schema"], "killstata_spec_curve")
            self.assertEqual(res["version"], 1)
            self.assertEqual(res["summary"]["totalSpecs"], 24)
            self.assertEqual(res["summary"]["convergedSpecs"], 24)
            # 真值 beta = 2.5，中位数与基准估计应紧密围绕 2.5
            self.assertIsNotNone(res["summary"]["medianEstimate"])
            self.assertAlmostEqual(res["summary"]["medianEstimate"], 2.5, delta=0.15)
            self.assertAlmostEqual(res["summary"]["baselineEstimate"], 2.5, delta=0.15)
            self.assertEqual(res["summary"]["shareSameSign"], 1.0)
            self.assertEqual(res["summary"]["shareSignificant05"], 1.0)

            # points 按 estimate 升序排序且恰好一个 isBaseline=True
            ests = [p["estimate"] for p in res["points"]]
            self.assertEqual(ests, sorted(ests))
            baselines = [p for p in res["points"] if p["isBaseline"]]
            self.assertEqual(len(baselines), 1)
            self.assertEqual(baselines[0]["dimensions"]["fe"], ["firm", "year"])

    def test_sha256_determinism(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            csv_path = self._make_dgp_csv(Path(td))
            kw = dict(
                y="y",
                treatment="treat",
                controls=["ctrl"],
                fe_sets=[["firm", "year"], ["firm"]],
                cluster_vars=["firm"],
                winsor_levels=[0.0, 0.02],
                estimators=["feols", "ols"],
            )
            r1 = run_spec_curve(csv_path, **kw)
            r2 = run_spec_curve(csv_path, **kw)
            self.assertEqual(r1["specSha256"], r2["specSha256"])
            self.assertEqual(len(r1["specSha256"]), 64)

    def test_rejects_illegal_subsample_operator(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            csv_path = self._make_dgp_csv(Path(td))
            with self.assertRaises(EngineError) as ctx:
                run_spec_curve(
                    csv_path,
                    y="y",
                    treatment="treat",
                    subsamples=[{"label": "evil", "column": "year", "op": "__import__('os')", "value": 2018}],
                )
            self.assertEqual(ctx.exception.code, "INVALID_ARGUMENT")

    def test_rejects_over_64_specs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            csv_path = self._make_dgp_csv(Path(td))
            with self.assertRaises(EngineError) as ctx:
                run_spec_curve(
                    csv_path,
                    y="y",
                    treatment="treat",
                    fe_sets=[[], ["firm"], ["year"], ["firm", "year"]],
                    cluster_vars=[None, "firm", "year"],
                    winsor_levels=[0.0, 0.01, 0.025],
                    estimators=["feols", "ols"],
                )
            self.assertEqual(ctx.exception.code, "SPEC_LIMIT_EXCEEDED")

    def test_cli_entrypoint(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            csv_path = self._make_dgp_csv(Path(td))
            req = {
                "dataPath": str(csv_path),
                "inputName": "dgp_panel.csv",
                "y": "y",
                "treatment": "treat",
                "feSets": [["firm", "year"]],
                "clusterVars": ["firm"],
                "winsorLevels": [0.0],
                "estimators": ["feols"],
            }
            proc = subprocess.run(
                [sys.executable, "-m", "killstata_econometrics_engine.spec_curve", "--request-json", json.dumps(req)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertEqual(out["schema"], "killstata_spec_curve")
            self.assertEqual(out["summary"]["convergedSpecs"], 1)


if __name__ == "__main__":
    unittest.main()
