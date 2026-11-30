"""手写估计量的验证文件：用一个已知正确的估计量（OLS 斜率）和一个故意有偏的估计量检验验证本身是否有效。"""
import json
import tempfile
import unittest
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.validation import check_validation, crosscheck, recovery_check

TRUTH = 2.0


def simulate(rng):
    x = rng.normal(size=400); u = rng.normal(size=400); return x, TRUTH * x + u


def ols_slope(data):
    x, y = data; return float((x * y).sum() / (x * x).sum())


def biased(data):  # 把斜率打了 8 折：一个“手写错了”的估计量
    return 0.8 * ols_slope(data)


class T(unittest.TestCase):
    def test_correct_estimator_recovers_truth_and_biased_one_does_not(self):
        good = recovery_check(ols_slope, simulate, TRUTH, tol=0.05, reps=100)
        bad = recovery_check(biased, simulate, TRUTH, tol=0.05, reps=100)
        self.assertTrue(good["passed"]); self.assertFalse(bad["passed"])
        self.assertLess(abs(good["bias"]), 0.05); self.assertAlmostEqual(bad["bias"], -0.4, delta=0.05)

    def test_files_are_deterministic_and_self_consistent(self):
        with tempfile.TemporaryDirectory() as d:
            recovery_check(ols_slope, simulate, TRUTH, tol=0.05, reps=60, path=Path(d) / "a.json"); recovery_check(ols_slope, simulate, TRUTH, tol=0.05, reps=60, path=Path(d) / "b.json")
            self.assertEqual((Path(d) / "a.json").read_bytes(), (Path(d) / "b.json").read_bytes())
            self.assertEqual(check_validation(json.loads((Path(d) / "a.json").read_text())), [])

    def test_crosscheck_passes_close_and_fails_far(self):
        self.assertTrue(crosscheck(1.0001, 1.0, tol=1e-3)["passed"]); self.assertFalse(crosscheck(1.1, 1.0, tol=1e-3)["passed"])

    def test_invalid_arguments(self):
        for kw in ({"reps": 10}, {"tol": 0.0}, {"tol": float("nan")}):
            with self.assertRaises(EngineError):
                recovery_check(ols_slope, simulate, TRUTH, **{"tol": 0.05, "reps": 60, **kw})
        with self.assertRaises(EngineError):
            crosscheck(float("nan"), 1.0, tol=0.1)
        with self.assertRaises(EngineError):
            recovery_check(lambda d: float("nan"), simulate, TRUTH, tol=0.05, reps=60)

    def test_checker_rejects_tampered_files(self):
        good = recovery_check(ols_slope, simulate, TRUTH, tol=0.05, reps=60)
        cc = crosscheck(1.0001, 1.0, tol=1e-3)
        self.assertEqual(check_validation(good), []); self.assertEqual(check_validation(cc), [])
        cases = {
            "把没通过的改成通过": (recovery_check(biased, simulate, TRUTH, tol=0.05, reps=60), lambda d: d.__setitem__("passed", True)),
            "改了 bias": (good, lambda d: d.__setitem__("bias", 0.0001)),
            "reps 太少": (good, lambda d: d.__setitem__("reps", 5)),
            "crosscheck 改 passed": (crosscheck(1.5, 1.0, tol=1e-3), lambda d: d.__setitem__("passed", True)),
            "crosscheck 改 abs_diff": (cc, lambda d: d.__setitem__("abs_diff", 0.0)),
            "schema 不对": (good, lambda d: d.__setitem__("schema", "x")),
            "缺字段": (good, lambda d: d.pop("tol")),
        }
        for name, (doc, mut) in cases.items():
            d = json.loads(json.dumps(doc)); mut(d); self.assertNotEqual(check_validation(d), [], name)


if __name__ == "__main__":
    unittest.main()
