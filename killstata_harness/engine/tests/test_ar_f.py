"""同方差 AR-F 的集合、坏输入和独立 statsmodels F 对照；无 Provider/Native。"""
import hashlib
import importlib.util
import inspect
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import numpy as np
from scipy import stats
from statsmodels.regression.linear_model import OLS

from killstata_econometrics_engine.errors import EngineError


_CORE = Path(__file__).resolve().parents[1] / "src/killstata_econometrics_engine/ar_f.py"
_HARNESS = next(parent for parent in Path(__file__).resolve().parents if (parent / "engine/pyproject.toml").is_file())
_F_ATOL = 1e-9  # 在首次执行前固定；仅算法对照，不修改旧题面端点容差。
_MODULE = None
REFERENCE_EVIDENCE = []
UNAVAILABLE_EVIDENCE = []
STATSMODELS_FITS = 0


def orthogonal(n=8):
    if n == 4:
        return np.array([1., 1., -1., -1.]), np.array([1., -1., 1., -1.]), np.array([1., -1., -1., 1.]), None
    w = np.array([-1.] * 4 + [1.] * 4)
    z = np.array([-1., -1., 1., 1., -1., -1., 1., 1.])
    u = np.array([-1., 1., -1., 1., -1., 1., -1., 1.])
    return w, z, u, w * z


def member(intervals, beta):
    return any((item["lower"] is None or beta >= item["lower"]) and
               (item["upper"] is None or beta <= item["upper"]) for item in intervals)


class ArFTests(unittest.TestCase):
    def module(self):
        global _MODULE
        self.assertTrue(_CORE.is_file(), "AR-F scientific core is missing")
        if _MODULE is None:
            spec = importlib.util.spec_from_file_location("killstata_econometrics_engine.ar_f", _CORE)
            _MODULE = importlib.util.module_from_spec(spec); spec.loader.exec_module(_MODULE)
        return _MODULE

    def run_core(self, y, x, z, w, **kwargs):
        value = self.module().ar_f_confidence_set(y, x, z, w, **kwargs)
        self.assertEqual(set(value), {"schema", "version", "nobs", "alpha", "dfn", "dfd", "confidenceSet"})
        self.assertEqual((value["schema"], value["version"], value["nobs"], value["alpha"], value["dfn"], value["dfd"]),
                         ("killstata_ar_f_result", 1, len(y), .05, 1, len(y) - 3))
        self.assertEqual(set(value["confidenceSet"]), {"intervals"})
        intervals = value["confidenceSet"]["intervals"]; self.assertLessEqual(len(intervals), 2)
        for item in intervals:
            self.assertEqual(set(item), {"lower", "upper", "lowerClosed", "upperClosed"})
            for side in ("lower", "upper"):
                self.assertIs(type(item[side + "Closed"]), bool)
                self.assertEqual(item[side + "Closed"], item[side] is not None)
                if item[side] is not None:
                    self.assertIs(type(item[side]), float); self.assertTrue(np.isfinite(item[side]))
        self.assertEqual(json.loads(json.dumps(value, allow_nan=False)), value)
        return value

    def compare_actual_f(self, name, y, x, z, w, result, grid):
        global STATSMODELS_FITS
        design = np.column_stack([np.ones(len(y)), w, z]); critical = float(stats.f.ppf(.95, 1, len(y) - 3))
        intervals = result["confidenceSet"]["intervals"]
        endpoints = sorted({value for item in intervals for value in (item["lower"], item["upper"]) if value is not None})
        probes = sorted(set(grid + [value + offset for value in endpoints for offset in (-.01, .01)]))
        records = []
        for beta, endpoint in [(v, False) for v in probes] + [(v, True) for v in endpoints]:
            fit = OLS(y - beta * x, design, missing="raise", hasconst=True).fit(); STATSMODELS_FITS += 1
            test = fit.f_test(np.array([[0., 0., 1.]])); actual = float(np.asarray(test.fvalue).item())
            self.assertEqual((float(test.df_num), float(test.df_denom), fit.cov_type), (1., float(len(y) - 3), "nonrobust"))
            if endpoint:
                self.assertAlmostEqual(actual, critical, delta=_F_ATOL)
            else:
                self.assertEqual(member(intervals, beta), actual <= critical, (name, beta, actual, intervals))
            records.append({"beta": float(beta), "endpoint": endpoint, "actualF": actual if np.isfinite(actual) else None,
                            "actualFIsInfinite": bool(np.isinf(actual)), "criticalF": critical, "actualResidualSS": float(fit.ssr)})
        REFERENCE_EVIDENCE.append({"name": name, "result": result, "actualStatsmodelsFChecks": records})

    def numeric_unavailable(self, y, x, z, w, name):
        module = self.module(); original = module._unavailable; snapshots = []
        def capture():
            frame = inspect.currentframe().f_back
            while frame:
                if frame.f_code.co_filename == str(_CORE):
                    def numeric(value):
                        if isinstance(value, (list, tuple)): return [numeric(item) for item in value]
                        if isinstance(value, (int, float, np.integer, np.floating)):
                            return float(value) if np.isfinite(value) else str(value)
                        return None
                    keys = ("a", "b", "c", "discriminant", "gram", "number", "error", "znorm", "projection_error", "ratio", "endpoint", "root")
                    snapshots.append({"function": frame.f_code.co_name, "values": {key: numeric(frame.f_locals[key]) for key in keys if key in frame.f_locals}})
                frame = frame.f_back
            original()
        with patch.object(module, "_unavailable", capture), self.assertRaises(EngineError) as raised:
            module.ar_f_confidence_set(y, x, z, w)
        self.assertEqual(raised.exception.code, "ARCI_NUMERIC_UNAVAILABLE")
        self.assertEqual(raised.exception.message_zh, "当前数据的 AR-F 置信集无法可靠计算。")
        UNAVAILABLE_EVIDENCE.append({"name": name, "error": raised.exception.as_dict(), "rawNumericSnapshots": snapshots})

    def test_n4_nonzero_numerator_f_pole_is_rejection_and_data_still_works(self):
        global STATSMODELS_FITS
        w, z, u, _ = orthogonal(4); x, y = 2 * z + u, z + 2 * u
        result = self.run_core(y, x, z, w)
        self.assertEqual(len(result["confidenceSet"]["intervals"]), 2)
        self.assertFalse(member(result["confidenceSet"]["intervals"], 2.))
        self.compare_actual_f("n4_regular_beta", y, x, z, w, result, [-2., 0.])
        fit = OLS(y - 2 * x, np.column_stack([np.ones(4), w, z]), hasconst=True).fit(); STATSMODELS_FITS += 1
        self.assertAlmostEqual(float(fit.ssr), 0., delta=1e-28)
        self.assertAlmostEqual(float(fit.params[-1]), -3., delta=1e-12)
        self.assertEqual(float(fit.df_resid), 1.)
        self.assertAlmostEqual(float(fit.cov_params()[-1, -1]), 0., delta=1e-28)
        REFERENCE_EVIDENCE.append({"name": "n4_exact_pole", "beta": 2., "actualRSS": 0., "actualZCoefficient": -3.,
                                   "actualDfResid": 1., "comparison": "positive_numerator_zero_RSS_is_rejection",
                                   "statsmodelsFTestLimitation": "rank_zero_covariance; original NaN preserved in first-suite.log"})

    def test_fixed_orthogonal_bounded_two_rays_all_real_and_empty(self):
        w, z, u, v = orthogonal()
        cases = [("bounded", .5 * (2 * z + u) + v + .25 * u, 2 * z + u, 1),
                 ("two_rays", 2 * z + v + .1 * u, .2 * z + u, 2),
                 ("all_real", v, u, 1), ("empty", 2 * z + v, np.zeros(8), 0)]
        for name, y, x, count in cases:
            with self.subTest(name=name):
                result = self.run_core(y, x, z, w); intervals = result["confidenceSet"]["intervals"]
                self.assertEqual(len(intervals), count)
                if name == "all_real": self.assertIsNone(intervals[0]["lower"]); self.assertIsNone(intervals[0]["upper"])
                if name == "two_rays": self.assertIsNone(intervals[0]["lower"]); self.assertIsNone(intervals[1]["upper"])
                self.compare_actual_f(name, y, x, z, w, result, [-2., 0., 2.])

    def test_exact_control_collinearity_of_x_can_return_empty_or_all_real(self):
        w, z, _, v = orthogonal(); x = 3 + 2 * w
        for name, y, count in (("control_x_all_real", v, 1), ("control_x_empty", 2 * z + v, 0)):
            with self.subTest(name=name):
                result = self.run_core(y, x, z, w); self.assertEqual(len(result["confidenceSet"]["intervals"]), count)
                self.compare_actual_f(name, y, x, z, w, result, [-2., 0., 2.])

    def test_exact_algebra_subroutine_handles_degenerate_topologies(self):
        for coefficients in ((1., 0., -1.), (-1., 0., 1.), (-1., 0., -1.), (1., 0., 1.),
                             (1., -2., 1.), (-1., 2., -1.), (0., 1., -1.), (0., -1., 1.), (0., 0., 0.), (0., 0., 1.)):
            with self.subTest(coefficients=coefficients):
                intervals = self.module()._solve_quadratic(*coefficients)
                for beta in (-2., -1., 0., 1., 2.):
                    a, b, c = coefficients
                    self.assertEqual(member(intervals, beta), (a * beta + b) * beta + c <= 0)

    def test_zero_over_zero_and_near_collinearity_do_not_become_fake_singletons(self):
        w, z, u, v = orthogonal(); x = 2 * z + u
        self.numeric_unavailable(.5 * x + 2 * w + 1, x, z, w, "true_0_over_0")
        self.numeric_unavailable(.5 * x + 2 * w + 1 + 1e-15 * v, x, z, w, "unresolved_0_over_0")
        self.numeric_unavailable(2 * z + v, w + 1e-15 * u, z, w, "unresolved_control_collinearity")

    def test_near_zero_quadratic_or_discriminant_is_not_silently_zeroed(self):
        w, z, u, v = orthogonal(); boundary = np.sqrt(stats.f.ppf(.95, 1, 5) / 5)
        for change in (0., -1e-15, 1e-15):
            with self.subTest(change=change):
                self.numeric_unavailable(2 * z + v, boundary * (1 + change) * z + u, z, w, "near_a:" + str(change))
                self.numeric_unavailable(boundary * (1 + change) * z + v, u, z, w, "near_discriminant:" + str(change))

    def test_rank_failures_and_near_rank_ambiguity_reject_without_dropping_controls(self):
        w, z, u, v = orthogonal()
        for bad_w, bad_z in ((np.ones(8), z), (w, np.ones(8)), (w, 2 * w + 3)):
            with self.subTest(w=bad_w.tolist(), z=bad_z.tolist()), self.assertRaises(EngineError) as raised:
                self.module().ar_f_confidence_set(v, u, bad_z, bad_w)
            self.assertEqual(raised.exception.code, "DESIGN_MATRIX_RANK_DEFICIENT")
        self.numeric_unavailable(v, u, w + 1e-15 * z, w, "near_control_instrument_rank")

    def test_bad_types_shapes_lengths_nonfinite_and_alpha_are_actually_rejected(self):
        w, z, u, v = orthogonal()
        bad = [None, "12345678", [], np.zeros((8, 1)), [1.] * 7, [1.] * 3, ["1"] * 8,
               [True] + [1.] * 7, np.array([1., True] + [1.] * 6, dtype=object), np.ones(8, dtype=bool),
               [complex(1, 0)] * 8, [np.nan] + [1.] * 7, [np.inf] + [1.] * 7,
               np.ma.array(np.ones(8), mask=[True] + [False] * 7)]
        for index in range(4):
            for value in bad:
                arguments = [v, u, z, w]; arguments[index] = value
                with self.subTest(index=index, type=type(value).__name__), self.assertRaises(EngineError) as raised:
                    self.module().ar_f_confidence_set(*arguments)
                self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
        for alpha in (True, None, "0.05", .1, .95, 0., np.nan, np.inf, np.array(.05)):
            with self.subTest(alpha=str(alpha)), self.assertRaises(EngineError) as raised:
                self.module().ar_f_confidence_set(v, u, z, w, alpha=alpha)
            self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
        for count in (0, 1, 3):
            with self.subTest(count=count), self.assertRaises(EngineError) as raised:
                self.module().ar_f_confidence_set(*([np.arange(count)] * 4))
            self.assertEqual(raised.exception.code, "INVALID_ARGUMENT")
        self.numeric_unavailable([2 ** 53 + int(value) for value in u], u, z, w, "integer_precision_loss")

    def test_inputs_remain_unchanged_and_units_and_order_are_preserved(self):
        w, z, u, v = orthogonal(); x = 2 * z + u; y = .5 * x + .25 * u + v
        original = [values.copy() for values in (y, x, z, w)]
        for values in (y, x, z, w): values.setflags(write=False)
        first = self.run_core(y, x, z, w)["confidenceSet"]["intervals"][0]
        permutation = [7, 0, 2, 4, 1, 6, 3, 5]
        changed = self.run_core(5 * y[permutation], 3 * x[permutation], z[permutation], w[permutation])["confidenceSet"]["intervals"][0]
        for key in ("lower", "upper"): self.assertAlmostEqual(changed[key], first[key] * 5 / 3, delta=1e-12)
        for before, after in zip(original, (y, x, z, w)): np.testing.assert_array_equal(before, after)
        self.numeric_unavailable(1e200 * y, 1e-200 * x, z, w, "endpoint_overflow")

    def test_original_c16_and_three_already_fixed_seeds_once(self):
        case = _HARNESS / "evals/cases/c16-ar-ci"
        samples = []
        tol_abs = 0.0006
        if (case / "data.csv").is_file():
            raw = (case / "data.csv").read_bytes()
            metadata = json.loads((case / "case.json").read_text())
            reference = json.loads((case / "reference.json").read_text())
            self.assertEqual(hashlib.sha256(raw).hexdigest(), metadata["data"][0]["sha256"])
            tol_abs = reference["tol_abs"]
            table = np.genfromtxt(io.BytesIO(raw), names=True, delimiter=",")
            samples.append(("legacy-c16", np.column_stack([table[key] for key in ("y", "x", "z", "w")]),
                            [(reference["ar_lower"], reference["ar_upper"])]))
        expectations = [("strong", 2026111601, 1., [(.4092623691341381, .5378875176547789)]),
                        ("weak", 2026111602, .03, [(None, None)]),
                        ("zero", 2026111603, 0., [(.9719871103956116, 41.56271938977206)])]
        for name, seed, pi, expected in expectations:
            generator = np.random.default_rng(seed); w, z = generator.normal(size=1000), generator.normal(size=1000)
            error = generator.multivariate_normal([0, 0], [[1, .6], [.6, 1]], size=1000)
            x = pi * z + .3 * w + error[:, 1]; y = .5 * x + .4 * w + error[:, 0]
            samples.append((name, np.round(np.column_stack([y, x, z, w]), 6), expected))
        for name, data, expected in samples:
            with self.subTest(name=name):
                y, x, z, w = data.T; result = self.run_core(y, x, z, w); intervals = result["confidenceSet"]["intervals"]
                self.assertEqual(len(intervals), len(expected))
                for actual, pair in zip(intervals, expected):
                    for key, endpoint in zip(("lower", "upper"), pair):
                        if endpoint is None: self.assertIsNone(actual[key])
                        else: self.assertAlmostEqual(actual[key], endpoint, delta=tol_abs)
                self.compare_actual_f(name, y, x, z, w, result, [-10., -2., -1., 0., 1., 2., 10.])


if __name__ == "__main__":
    unittest.main()
