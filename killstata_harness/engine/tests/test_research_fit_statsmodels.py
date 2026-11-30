"""SM公式OLS调用时身份绑定；合成数据不认证来源或研究识别。"""
import copy
import gc
import subprocess
import sys
import weakref
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd
import statsmodels.formula.api as smf
from statsmodels.regression.linear_model import OLS, RegressionResultsWrapper
from patsy import PatsyError

import killstata_econometrics_engine as engine
from killstata_econometrics_engine import research
from killstata_econometrics_engine.errors import EngineError


COMPONENTS = [("rid", "synthetic:left", "a" * 64)]


def frame(missing=True):
    rng = np.random.default_rng(20261114)
    data = pd.DataFrame({"rid": [f"R{i:03d}" for i in range(1, 26)],
                         "x": rng.normal(size=25)})
    data["y"] = 2.5 * data.x + rng.normal(size=25)
    if missing:
        data.loc[0, "y"] = np.nan
        data.loc[7, "x"] = np.nan
    data = data.iloc[::-1].copy()
    data.index = [i // 2 for i in range(len(data))]
    return data


class StatsmodelsFitBindingTests(unittest.TestCase):
    def test_native_math_and_duplicate_index_missing_oracle(self):
        self.assertTrue(callable(getattr(engine, "fit_statsmodels_ols", None)), "公开拟合API缺失")
        self.assertIs(engine.fit_statsmodels_ols, research.fit_statsmodels_ols)
        from killstata_econometrics_engine.research_fit import _lookup_model_sample
        d = frame()
        native = smf.ols("y ~ x", data=d.copy(deep=True), eval_env=-1).fit(cov_type="HC1", use_t=True)
        result = engine.fit_statsmodels_ols("y ~ x", d, components=COMPONENTS,
                                          fit_kwargs={"cov_type": "HC1", "use_t": True})
        self.assertIs(type(result), RegressionResultsWrapper)
        for name in ("params", "bse", "tvalues", "pvalues"):
            np.testing.assert_array_equal(getattr(result, name), getattr(native, name))
        np.testing.assert_array_equal(result.cov_params(), native.cov_params())
        np.testing.assert_array_equal(result.conf_int(), native.conf_int())
        self.assertEqual((result.nobs, result.df_model, result.df_resid, result.use_t),
                         (native.nobs, native.df_model, native.df_resid, native.use_t))
        binding = _lookup_model_sample(result)
        self.assertIsNotNone(binding)
        self.assertEqual(binding["input"], engine.hash_row_identities(d, components=COMPONENTS))
        # 手工R025..R002中排除R008；原缺失位置17和24，实际物理样本23行。
        ids = [f"R{i:03d}" for i in range(25, 1, -1) if i != 8]
        oracle = pd.DataFrame({"rid": ids})
        self.assertEqual(binding["used"], engine.hash_row_identities(oracle, components=COMPONENTS))
        np.testing.assert_array_equal(result.model.endog, d.iloc[[i for i in range(25) if i not in (17, 24)]].y)
        self.assertEqual(binding["used"]["physical_count"], 23)


    def fit(self, data=None, **kwargs):
        return engine.fit_statsmodels_ols("y ~ x", frame() if data is None else data,
                                          components=COMPONENTS, **kwargs)

    def lookup(self, result):
        from killstata_econometrics_engine.research_fit import _lookup_model_sample
        return _lookup_model_sample(result)

    def test_no_missing_and_clean_builtin_transform_match_native_exactly(self):
        d = frame(False)
        for options in (None, {"method": "qr", "cov_type": "HC3", "use_t": False}):
            with self.subTest(options=options):
                native = smf.ols("y ~ I(x ** 2) + x", d, eval_env=-1).fit(**(options or {}))
                result = engine.fit_statsmodels_ols("y ~ I(x ** 2) + x", d, components=COMPONENTS, fit_kwargs=options)
                np.testing.assert_array_equal(result.params, native.params)
                np.testing.assert_array_equal(result.cov_params(), native.cov_params())
                np.testing.assert_array_equal(result.conf_int(), native.conf_int())
                self.assertEqual((result.df_model, result.df_resid, result.use_t),
                                 (native.df_model, native.df_resid, native.use_t))
                self.assertEqual(self.lookup(result)["input"], self.lookup(result)["used"])

    def test_external_caller_function_is_not_captured(self):
        def caller_only(value):
            return value * 2
        self.assertTrue(callable(caller_only))
        with self.assertRaises(PatsyError):
            engine.fit_statsmodels_ols("y ~ caller_only(x)", frame(), components=COMPONENTS)
        with self.assertRaises(PatsyError):
            smf.ols("y ~ caller_only(x)", frame(), eval_env=-1)

    def test_input_and_fit_kwargs_unchanged_one_native_constructor_and_fit(self):
        d = frame(False); d.attrs["rowIdentity"] = {"claimed": True}
        before = d.copy(deep=True); attrs = copy.deepcopy(d.attrs)
        groups = np.arange(25) % 5
        options = {"method": "qr", "cov_type": "cluster", "use_t": True,
                   "cov_kwds": {"groups": groups, "use_correction": False}}
        original_fit = OLS.fit
        seen = []
        def capture(model, **kwargs):
            native_result = original_fit(model, **kwargs)
            seen.append((model, kwargs, native_result))
            return native_result
        with patch.object(smf, "ols", wraps=smf.ols) as constructor, patch.object(OLS, "fit", capture):
            result = self.fit(d, fit_kwargs=options)
        self.assertEqual(constructor.call_count, 1); self.assertEqual(len(seen), 1)
        self.assertIs(result, seen[0][2])
        self.assertEqual(constructor.call_args.kwargs["eval_env"], -1)
        self.assertIs(constructor.call_args.kwargs["data"], result.model.data.frame)
        self.assertIsNot(result.model.data.frame, d)
        self.assertEqual(seen[0][1]["method"], "qr")
        self.assertIs(seen[0][1]["cov_kwds"], options["cov_kwds"])
        self.assertIs(seen[0][1]["cov_kwds"]["groups"], groups)
        self.assertEqual(options["method"], "qr"); self.assertEqual(options["use_t"], True)
        self.assertEqual(set(options), {"method", "cov_type", "use_t", "cov_kwds"})
        pd.testing.assert_frame_equal(d, before); self.assertEqual(d.attrs, attrs)
        self.assertIsNotNone(self.lookup(result))

    def test_invalid_input_and_components_reject_before_native_construction(self):
        cases = []
        for formula in (None, False, 1, "", "  ", []):
            cases.append((formula, frame(), COMPONENTS, None))
        for d in (None, [], {}, np.zeros((2, 2)), frame().iloc[:0], frame().rename(columns={"x": "rid"})):
            cases.append(("y ~ x", d, COMPONENTS, None))
        class DerivedFrame(pd.DataFrame):
            pass
        cases.append(("y ~ x", DerivedFrame(frame()), COMPONENTS, None))
        multi = frame(); multi.columns = pd.MultiIndex.from_tuples([(v, "a") for v in multi.columns])
        cases.append(("y ~ x", multi, COMPONENTS, None))
        for options in (False, [], "{}", 1):
            cases.append(("y ~ x", frame(), COMPONENTS, options))
        for components in (None, [], {}, set(), [("rid", "source")], [("missing", "source", "a" * 64)],
                           [("rid", "source", "bad")], [("rid", "", "a" * 64)], COMPONENTS * 2):
            cases.append(("y ~ x", frame(), components, None))
        for values in ([None] + [f"R{i}" for i in range(24)],
                       [1] + [f"R{i}" for i in range(24)],
                       [True] + list(range(24)), [1.0] + list(range(24)),
                       ["duplicate"] * 25, [2**63] + list(range(24))):
            d = frame(); d["rid"] = pd.Series(values, index=d.index, dtype=object)
            cases.append(("y ~ x", d, COMPONENTS, None))
        with patch.object(smf, "ols") as constructor:
            for formula, data, components, options in cases:
                with self.subTest(formula=formula, data_type=type(data), components=components, options=options):
                    with self.assertRaises(EngineError):
                        engine.fit_statsmodels_ols(formula, data, components=components, fit_kwargs=options)
            constructor.assert_not_called()

    def test_native_constructor_and_fit_exceptions_propagate_by_identity(self):
        failure = RuntimeError("native failure")
        with patch.object(smf, "ols", side_effect=failure):
            with self.assertRaises(RuntimeError) as raised:
                self.fit()
            self.assertIs(raised.exception, failure)
        with patch.object(OLS, "fit", side_effect=failure) as fit:
            with self.assertRaises(RuntimeError) as raised:
                self.fit()
            self.assertIs(raised.exception, failure); self.assertEqual(fit.call_count, 1)

    def test_reordering_changed_ids_and_reset_index(self):
        d = frame(False)
        original = self.lookup(self.fit(d))["used"]
        reverse = self.lookup(self.fit(d.iloc[::-1]))["used"]
        self.assertNotEqual(original["ordered_hash"], reverse["ordered_hash"])
        self.assertEqual(original["set_hash"], reverse["set_hash"])
        self.assertEqual(original, self.lookup(self.fit(d.reset_index(drop=True)))["used"])
        other = d.copy(); other["rid"] = [f"other-{i}" for i in range(25)]
        changed = self.lookup(self.fit(other))["used"]
        self.assertEqual(original["physical_count"], changed["physical_count"])
        self.assertNotEqual(original["set_hash"], changed["set_hash"])

    def test_frozen_ids_ignore_late_caller_and_library_frame_mutation(self):
        d = frame(); declarations = copy.deepcopy(COMPONENTS)
        result = engine.fit_statsmodels_ols("y ~ x", d, components=declarations)
        before = self.lookup(result)
        d["rid"] = "caller-late"; d["x"] = -100; d.attrs["forged"] = {"matched": True}
        result.model.data.frame["rid"] = "library-late"
        result.model.data.frame.attrs["model_sample"] = {"managed": True}
        declarations[0] = ("rid", "forged-source", "b" * 64)
        self.assertEqual(self.lookup(result), before)
        self.assertEqual(set(before), {"library", "library_version", "entrypoint", "components", "input", "used"})
        self.assertEqual(before["components"], [{"column": "rid", "source_ref": "synthetic:left", "namespace": "a" * 64}])

    def test_lookup_returns_fresh_projection_and_no_caller_registration(self):
        result = self.fit(); expected = self.lookup(result)
        first = self.lookup(result)
        first["used"]["ordered_hash"] = "f" * 64
        first["components"][0]["source_ref"] = "forged"
        first["input"].clear()
        self.assertEqual(self.lookup(result), expected)
        native = smf.ols("y ~ x", frame(), eval_env=-1).fit()
        native.__dict__["_sample_binding"] = expected
        native.model.data.frame.attrs["model_sample"] = expected
        self.assertIsNone(self.lookup(native))
        for absent in (None, {}, object(), result._results, copy.copy(result), copy.deepcopy(result), result.model.fit()):
            with self.subTest(type=type(absent)):
                self.assertIsNone(self.lookup(absent))

    def test_raw_or_model_object_substitution_invalidates(self):
        result = self.fit(); other = self.fit()
        result._results = other._results
        self.assertIsNone(self.lookup(result))
        result = self.fit(); result._results.model = other.model
        self.assertIsNone(self.lookup(result))
        result = self.fit(); result.model = other.model
        self.assertIsNone(self.lookup(result))

    def test_design_mask_and_nobs_mutations_invalidate(self):
        mutations = [
            lambda r: setattr(r.model, "endog", r.model.endog + 1),
            lambda r: setattr(r.model, "exog", r.model.exog + 1),
            lambda r: setattr(r.model, "exog", r.model.exog[:-1]),
            lambda r: r._results._cache.__setitem__("nobs", r.nobs + 1),
            lambda r: setattr(r.model.data, "missing_row_idx", [0, 24]),
            lambda r: setattr(r.model.data, "missing_row_idx", [True, 24]),
            lambda r: setattr(r.model.data, "missing_row_idx", [17, 17]),
            lambda r: setattr(r.model.data, "missing_row_idx", [17.0, 24]),
            lambda r: setattr(r.model.data, "missing_row_idx", [-1, 24]),
            lambda r: setattr(r.model.data, "missing_row_idx", [17, 25]),
            lambda r: setattr(r.model.data, "missing_row_idx", None),
            lambda r: setattr(r.model.data, "model_spec", object()),
        ]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                result = self.fit(); self.assertIsNotNone(self.lookup(result)); mutate(result)
                self.assertIsNone(self.lookup(result))

    def test_saved_mathematics_mutations_invalidate(self):
        def change_ci(r):
            ci = np.asarray(r.conf_int()).copy(); ci[0, 0] += 1
            r.conf_int = lambda *a, **k: ci
        def change_covariance(r):
            cov = np.asarray(r.cov_params()).copy(); cov[0, 0] += 1
            r.cov_params = lambda *a, **k: cov
        mutations = [
            lambda r: r._results.params.__setitem__(0, r._results.params[0] + 1),
            *[lambda r, name=name: r._results._cache[name].__setitem__(0, r._results._cache[name][0] + 1)
              for name in ("bse", "tvalues", "pvalues")],
            change_ci, change_covariance,
            lambda r: setattr(r._results, "df_resid", r.df_resid + 1),
            lambda r: setattr(r._results, "use_t", not r.use_t),
            lambda r: setattr(r.model.data, "xnames", ["Intercept", "changed"]),
            lambda r: setattr(r.model, "formula", "y ~ changed"),
        ]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                result = self.fit(); self.assertIsNotNone(self.lookup(result)); mutate(result)
                self.assertIsNone(self.lookup(result))

    def test_cluster_groups_saved_count_mutation_invalidates_without_changing_fit(self):
        d = frame(False); groups = np.arange(25) % 5
        result = self.fit(d, fit_kwargs={"cov_type": "cluster", "cov_kwds": {"groups": groups}, "use_t": True})
        self.assertIsNotNone(self.lookup(result))
        result.cov_kwds["groups"] = np.zeros(25)
        self.assertIsNone(self.lookup(result))

    def test_successful_native_fit_with_missing_evidence_keeps_result_unbound(self):
        original = smf.ols
        def without_mask(*args, **kwargs):
            model = original(*args, **kwargs)
            del model.data.missing_row_idx
            return model
        with patch.object(smf, "ols", side_effect=without_mask) as constructor:
            result = self.fit()
        self.assertIs(type(result), RegressionResultsWrapper)
        self.assertEqual(result.nobs, 23); self.assertEqual(constructor.call_count, 1)
        self.assertIsNone(self.lookup(result))
        from killstata_econometrics_engine import research_fit
        with patch.object(research_fit, "_mathematics", side_effect=ValueError("no projection")):
            result = self.fit()
        self.assertEqual(result.nobs, 23); self.assertIsNone(self.lookup(result))
        with patch("importlib.metadata.version", return_value="future"):
            result = self.fit()
        self.assertEqual(result.nobs, 23); self.assertIsNone(self.lookup(result))


    def test_composite_integer_id_and_component_order(self):
        d = frame(False)
        d["left"] = np.repeat(np.arange(5), 5)
        d["right"] = np.tile(np.arange(5), 5)
        components = [("left", "left-source", "b" * 64), ("right", "right-source", "c" * 64)]
        result = engine.fit_statsmodels_ols("y ~ x", d, components=components)
        self.assertEqual(self.lookup(result)["used"], engine.hash_row_identities(d, components=components))
        reverse = engine.fit_statsmodels_ols("y ~ x", d, components=components[::-1])
        self.assertNotEqual(self.lookup(result)["used"]["set_hash"], self.lookup(reverse)["used"]["set_hash"])

    def test_initial_bad_mask_class_shape_or_projection_evidence_does_not_refit(self):
        original_fit = OLS.fit
        def bad_shape(model, **kwargs):
            result = original_fit(model, **kwargs)
            model.endog = model.endog[:-1]
            return result
        with patch.object(OLS, "fit", side_effect=bad_shape, autospec=True) as called:
            result = self.fit()
        self.assertEqual(called.call_count, 1); self.assertEqual(result.nobs, 23)
        self.assertIsNone(self.lookup(result))
        original = smf.ols
        for mask in ([True, 24], [17, 17], [17, 25], [17.0, 24], np.array([[17, 24]]), {17, 24}):
            with self.subTest(mask=mask):
                def altered(*a, **k):
                    model = original(*a, **k); model.data.missing_row_idx = mask
                    return model
                with patch.object(smf, "ols", side_effect=altered) as constructor:
                    result = self.fit()
                self.assertEqual(constructor.call_count, 1); self.assertEqual(result.nobs, 23)
                self.assertIsNone(self.lookup(result))
        def subclass_fit(model, **kwargs):
            result = original_fit(model, **kwargs)
            model.__class__ = type("UnprovenOLS", (OLS,), {})
            return result
        with patch.object(OLS, "fit", side_effect=subclass_fit, autospec=True):
            result = self.fit()
        self.assertEqual(result.nobs, 23); self.assertIsNone(self.lookup(result))


    def test_nonpatsy_backend_keeps_native_result_without_binding(self):
        import statsmodels.formula as formula
        original_engine = formula.options.formula_engine
        formula.options.formula_engine = "formulaic"
        try:
            result = self.fit(frame(False))
            self.assertIs(type(result), RegressionResultsWrapper)
            self.assertEqual(result.nobs, 25)
            self.assertEqual(formula.options.formula_engine, "formulaic")
            self.assertIsNone(self.lookup(result))
        finally:
            formula.options.formula_engine = original_engine
        self.assertEqual(formula.options.formula_engine, original_engine)
        # 已完成patsy拟合的事实不依赖后来全局配置；入口不替用户改配置。
        result = self.fit()
        before = self.lookup(result)
        self.assertIsNotNone(before)
        formula.options.formula_engine = "formulaic"
        try:
            self.assertEqual(self.lookup(result), before)
            self.assertEqual(formula.options.formula_engine, "formulaic")
        finally:
            formula.options.formula_engine = original_engine
        self.assertIsNotNone(self.lookup(result))

    def test_weak_table_does_not_keep_result_raw_or_model_alive(self):
        from killstata_econometrics_engine.research_fit import _BINDINGS
        gc.collect(); count = len(_BINDINGS)
        result = self.fit(); refs = [weakref.ref(v) for v in (result, result._results, result.model)]
        self.assertEqual(len(_BINDINGS), count + 1)
        del result; gc.collect()
        self.assertTrue(all(ref() is None for ref in refs))
        self.assertEqual(len(_BINDINGS), count)

    def test_public_import_keeps_scientific_dependencies_lazy(self):
        process = subprocess.run([sys.executable, "-c",
            "import sys; from killstata_econometrics_engine import fit_statsmodels_ols; "
            "assert callable(fit_statsmodels_ols); "
            "assert not {'numpy', 'pandas', 'statsmodels'} & sys.modules.keys()"], capture_output=True, text=True)
        self.assertEqual(process.returncode, 0, process.stderr)


if __name__ == "__main__":
    unittest.main()
