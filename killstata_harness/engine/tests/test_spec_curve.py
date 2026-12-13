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

    def test_binary_treatment_and_dummy_not_winsorized_and_dropna_before_winsor(self) -> None:
        rng = np.random.default_rng(20261212)
        n = 400
        # 仅 5% 处理组（二元 0/1）与 4% 二元控制虚拟变量：winsor=0.05 绝不能截断二元变量
        treat = np.zeros(n, dtype=float)
        treat[:20] = 1.0
        rng.shuffle(treat)
        dummy_ctrl = np.zeros(n, dtype=float)
        dummy_ctrl[:16] = 1.0
        rng.shuffle(dummy_ctrl)
        x_cont = rng.normal(0.0, 2.5, size=n)
        eps = rng.normal(0.0, 0.25, size=n)
        y = 1.0 + 2.0 * treat + 1.5 * dummy_ctrl + 2.0 * x_cont + eps

        df = pd.DataFrame({
            "firm": [f"F{i % 40:02d}" for i in range(n)],
            "y": y,
            "treat": treat,
            "dummy_ctrl": dummy_ctrl,
            "x_cont": x_cont,
        })
        # 追加含缺失控制变量且 y 极端偏大的行，验证 dropna 发生在 winsor 分位计算之前
        extra_na = pd.DataFrame({
            "firm": [f"F{i % 40:02d}" for i in range(40)],
            "y": [1e6] * 40,
            "treat": [0.0] * 40,
            "dummy_ctrl": [0.0] * 40,
            "x_cont": [np.nan] * 40,
        })
        df_full = pd.concat([df, extra_na], ignore_index=True)

        with tempfile.TemporaryDirectory() as td:
            csv_path = Path(td) / "binary_treat.csv"
            df_full.to_csv(csv_path, index=False)
            res = run_spec_curve(
                csv_path,
                y="y",
                treatment="treat",
                controls=["dummy_ctrl", "x_cont"],
                fe_sets=[[]],
                cluster_vars=[None],
                winsor_levels=[0.0, 0.05],
                estimators=["feols"],
            )
            self.assertEqual(res["summary"]["convergedSpecs"], 2, res)
            by_w = {p["dimensions"]["winsor"]: p for p in res["points"]}
            self.assertEqual(by_w[0.0]["status"], "ok")
            self.assertEqual(by_w[0.05]["status"], "ok")
            # 真值 beta = 2.0：winsor=0.05 必须准确恢复 ~2.0，绝不因截断二元 treat 而膨胀 3x-20x 或崩溃
            self.assertAlmostEqual(by_w[0.0]["estimate"], 2.0, delta=0.2)
            self.assertAlmostEqual(by_w[0.05]["estimate"], 2.0, delta=0.25)
            self.assertEqual(by_w[0.05]["nobs"], n)

            # 对比删除 NaN 行后的纯干净样本：若 dropna 在 winsor 之前，两者 winsor=0.05 估计必须完全一致
            clean_path = Path(td) / "binary_treat_clean.csv"
            df.to_csv(clean_path, index=False)
            res_clean = run_spec_curve(
                clean_path,
                y="y",
                treatment="treat",
                controls=["dummy_ctrl", "x_cont"],
                fe_sets=[[]],
                cluster_vars=[None],
                winsor_levels=[0.05],
                estimators=["feols"],
            )
            self.assertAlmostEqual(by_w[0.05]["estimate"], res_clean["points"][0]["estimate"], places=12)


if __name__ == "__main__":
    unittest.main()
