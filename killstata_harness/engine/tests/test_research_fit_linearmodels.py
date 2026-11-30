"""LM PanelOLS 调用时声明行身份；不认证来源或研究识别。"""
import copy
import gc
import subprocess
import sys
import unittest
import weakref
from unittest.mock import patch

import numpy as np
import pandas as pd
from linearmodels.panel import PanelOLS
from linearmodels.panel.results import PanelEffectsResults

import killstata_econometrics_engine as engine
from killstata_econometrics_engine import research
from killstata_econometrics_engine.errors import EngineError


COMPONENTS = [("rid", "synthetic:panel", "a" * 64)]


def frame(missing=True):
    rng = np.random.default_rng(20261114)
    data = pd.DataFrame({"position": np.arange(1, 26),
                         "g": np.r_[np.repeat(np.arange(6), 4), 6],
                         "t": np.r_[np.tile(np.arange(4), 6), 0]})
    data["rid"] = [f"R{i:03d}" for i in data.position]
    data["x"] = rng.normal(size=len(data))
    data["y"] = .7 * data.x + .4 * data.g + rng.normal(size=len(data))
    data["w"] = 1.0 + data.position / 100
    data["const"] = 1.0
    data.loc[1, "t"] = 0
    if missing:
        data.loc[0, "y"] = np.nan
        data.loc[7, "x"] = np.nan
        data.loc[12, "w"] = np.nan
    return data.iloc[::-1].copy().set_index(["g", "t"])


class LinearmodelsFitBindingTests(unittest.TestCase):
    def fit(self, data=None, **kwargs):
        self.assertTrue(callable(getattr(engine, "fit_linearmodels_panel", None)), "公开LM拟合API缺失")
        options = {"components": COMPONENTS, "weights": "w", "entity_effects": True, "singletons": False}
        options.update(kwargs)
        return engine.fit_linearmodels_panel("y", ["x"], frame() if data is None else data, **options)

    def lookup(self, result):
        from killstata_econometrics_engine.research_fit import _lookup_model_sample
        return _lookup_model_sample(result)

    def test_native_math_and_two_stage_weight_missing_oracle(self):
        self.assertTrue(callable(getattr(engine, "fit_linearmodels_panel", None)), "公开LM拟合API缺失")
        self.assertIs(engine.fit_linearmodels_panel, research.fit_linearmodels_panel)
        from killstata_econometrics_engine.research_fit import _lookup_model_sample
        data = frame()
        native = PanelOLS(data.y, data[["x"]], weights=data.w,
                          entity_effects=True, singletons=False).fit(cov_type="robust", debiased=False)
        result = engine.fit_linearmodels_panel("y", ["x"], data, components=COMPONENTS,
            weights="w", entity_effects=True, singletons=False,
            fit_kwargs={"cov_type": "robust", "debiased": False})
        self.assertIs(type(result), PanelEffectsResults)
        self.assertIs(type(result.model), PanelOLS)
        for name in ("params", "std_errors", "tstats", "pvalues", "cov"):
            np.testing.assert_array_equal(getattr(result, name), getattr(native, name))
        np.testing.assert_array_equal(result.conf_int(), native.conf_int())
        self.assertEqual((result.nobs, result.df_model, result.df_resid),
                         (native.nobs, native.df_model, native.df_resid))
        binding = _lookup_model_sample(result)
        self.assertIsNotNone(binding)
        self.assertEqual(binding["input"], engine.hash_row_identities(data, components=COMPONENTS))
        ids = [f"R{i:03d}" for i in range(24, 1, -1) if i not in (8, 13)]
        oracle = pd.DataFrame({"rid": ids})
        self.assertEqual(binding["used"], engine.hash_row_identities(oracle, components=COMPONENTS))
        self.assertEqual(binding["used"]["physical_count"], 21)
        self.assertEqual(result.model.dependent.nobs, 4)
        self.assertEqual(result.model._x.shape[0], 25)

    def test_constructor_and_fit_once_same_native_result_input_and_kwargs_unchanged(self):
        data = frame(False); data.attrs["claim"] = {"matched": True}
        before = data.copy(deep=True); options = {"cov_type": "robust", "debiased": False}
        before_options = options.copy(); original_fit = PanelOLS.fit; seen = []
        def capture(model, **kwargs):
            result = original_fit(model, **kwargs); seen.append((model, kwargs, result)); return result
        with patch("linearmodels.panel.PanelOLS", wraps=PanelOLS) as constructor, patch.object(PanelOLS, "fit", capture):
            result = self.fit(data, fit_kwargs=options)
        self.assertEqual(constructor.call_count, 1); self.assertEqual(len(seen), 1)
        self.assertIs(result, seen[0][2]); self.assertEqual(options, before_options)
        pd.testing.assert_frame_equal(data, before)
        self.assertEqual(data.attrs, before.attrs)
        self.assertFalse(np.shares_memory(constructor.call_args.args[0].to_numpy(), data.y.to_numpy()))
        self.assertEqual(list(constructor.call_args.args[1].columns), ["x"])
        self.assertEqual(seen[0][1], options)

    def test_native_defaults_keep_singleton_and_duplicate_keys_no_intercept_added(self):
        data = frame(False)
        for flags in ({}, {"entity_effects": True}, {"entity_effects": True, "time_effects": True}):
            with self.subTest(flags=flags):
                native = PanelOLS(data.y, data[["x"]], **flags).fit()
                self.assertTrue(callable(getattr(engine, "fit_linearmodels_panel", None)))
                result = engine.fit_linearmodels_panel("y", ("x",), data, components=COMPONENTS, **flags)
                self.assertEqual(result.nobs, 25)
                self.assertIsNone(result.model._singleton_index)
                self.assertEqual(result.model.exog.vars, ["x"])
                self.assertFalse(result.model.dependent.index.is_unique)
                np.testing.assert_array_equal(result.params, native.params)
                self.assertEqual(self.lookup(result)["input"], self.lookup(result)["used"])

    def test_invalid_input_rejected_before_native_constructor(self):
        self.assertTrue(callable(getattr(engine, "fit_linearmodels_panel", None)))
        cases = [("", ["x"], frame(), {}), (True, ["x"], frame(), {}),
                 ("absent", ["x"], frame(), {}), ("y", "x", frame(), {}),
                 ("y", [], frame(), {}), ("y", ["x", "x"], frame(), {}),
                 ("y", ["absent"], frame(), {}), ("y", [1], frame(), {}),
                 ("y", ["x"], None, {}), ("y", ["x"], frame().iloc[:0], {}),
                 ("y", ["x"], frame().reset_index(), {}),
                 ("y", ["x"], frame().set_index("rid", append=True), {}),
                 ("y", ["x"], frame(), {"weights": True}),
                 ("y", ["x"], frame(), {"weights": "absent"}),
                 ("y", ["x"], frame(), {"fit_kwargs": []})]
        for name in ("entity_effects", "time_effects", "singletons", "drop_absorbed", "check_rank"):
            for value in (1, "false", None, np.bool_(True)):
                cases.append(("y", ["x"], frame(), {name: value}))
        for components in ([], [("absent", "ref", "a" * 64)], [("rid", "ref", "bad")],
                           [("rid", "ref", "a" * 64), ("rid", "ref", "a" * 64)]):
            cases.append(("y", ["x"], frame(), {"components": components}))
        for values in ([None] + [str(i) for i in range(24)], ["same"] * 25,
                       [True] + [str(i) for i in range(24)]):
            bad = frame(False); bad["rid"] = values
            cases.append(("y", ["x"], bad, {}))
        with patch("linearmodels.panel.PanelOLS") as constructor:
            for dependent, exog, data, options in cases:
                with self.subTest(dependent=dependent, exog=exog, options=options):
                    settings = {"components": COMPONENTS}; settings.update(options)
                    with self.assertRaises(EngineError):
                        engine.fit_linearmodels_panel(dependent, exog, data, **settings)
            constructor.assert_not_called()

    def test_native_constructor_and_fit_errors_propagate_exactly(self):
        failure = RuntimeError("native failure")
        with patch("linearmodels.panel.PanelOLS", side_effect=failure):
            with self.assertRaises(RuntimeError) as raised:
                self.fit()
            self.assertIs(raised.exception, failure)
        with patch.object(PanelOLS, "fit", side_effect=failure) as called:
            with self.assertRaises(RuntimeError) as raised:
                self.fit()
            self.assertIs(raised.exception, failure); self.assertEqual(called.call_count, 1)

    def test_reorder_same_count_different_ids_and_frozen_caller_data(self):
        data = frame(False); original = self.lookup(self.fit(data))
        reverse = self.lookup(self.fit(data.iloc[::-1]))
        self.assertNotEqual(original["used"]["ordered_hash"], reverse["used"]["ordered_hash"])
        self.assertEqual(original["used"]["set_hash"], reverse["used"]["set_hash"])
        changed = data.copy(); changed["rid"] = [f"OTHER-{i}" for i in range(len(changed))]
        self.assertNotEqual(original["used"]["set_hash"], self.lookup(self.fit(changed))["used"]["set_hash"])
        components = copy.deepcopy(COMPONENTS)
        result = self.fit(data, components=components); before = self.lookup(result)
        data["rid"] = "late"; data["x"] = -100; data.attrs["binding"] = {"matched": True}
        components[0] = ("rid", "forged", "b" * 64)
        self.assertEqual(self.lookup(result), before)

    def test_copy_other_result_and_forged_attributes_do_not_bind(self):
        result = self.fit(); expected = self.lookup(result)
        native = PanelOLS(frame(False).y, frame(False)[["x"]]).fit()
        native.__dict__["model_sample"] = expected
        for value in (None, {}, object(), native, copy.copy(result), copy.deepcopy(result), result.model.fit()):
            with self.subTest(type=type(value)):
                self.assertIsNone(self.lookup(value))
        first = self.lookup(result); first["used"].clear(); first["components"][0]["source_ref"] = "forged"
        self.assertEqual(self.lookup(result), expected)
        result.model = native.model
        self.assertIsNone(self.lookup(result))

    def test_mask_and_actual_panel_state_mutations_invalidate(self):
        def change_index(r, name):
            panel = getattr(r.model, name); panel.dataframe.index = panel.index[::-1]
        def rename_index(r):
            r.model.dependent.dataframe.index = r.model.dependent.index.set_names(["changed", "time"])
        mutations = [
            lambda r: r.model.not_null.__setitem__(0, False),
            lambda r: r.model._singleton_index.__setitem__(0, False),
            lambda r: setattr(r.model, "_not_null", r.model.not_null.astype(int)),
            lambda r: setattr(r.model, "_singleton_index", None),
            lambda r: setattr(r.model, "_singleton_index", r.model._singleton_index[:-1]),
            lambda r: setattr(r, "_not_null", np.zeros(25, dtype=bool)),
            lambda r: setattr(r, "_nobs", r.nobs + 1),
            lambda r: setattr(r.model, "_original_index", r.model._original_index[::-1]),
            rename_index,
            *[lambda r, name=name: getattr(r.model, name).dataframe.iloc.__setitem__((0, 0), 999)
              for name in ("dependent", "exog", "weights")],
            *[lambda r, name=name: change_index(r, name) for name in ("dependent", "exog", "weights")],
            lambda r: setattr(r.model.exog.dataframe, "columns", ["changed"]),
        ]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                result = self.fit(); self.assertIsNotNone(self.lookup(result)); mutate(result)
                self.assertIsNone(self.lookup(result))

    def test_saved_math_and_effect_mutations_invalidate(self):
        mutations = [lambda r: setattr(r, "_params", np.asarray(r._params) + 1),
                     lambda r: setattr(r, "_df_resid", r.df_resid + 1),
                     lambda r: setattr(r, "_debiased", not r._debiased),
                     lambda r: r.cov.iloc.__setitem__((0, 0), r.cov.iloc[0, 0] + 1),
                     lambda r: setattr(r.model, "_entity_effects", False)]
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                result = self.fit(); self.assertIsNotNone(self.lookup(result)); mutate(result)
                self.assertIsNone(self.lookup(result))

    def test_weak_binding_does_not_keep_result_or_model_alive(self):
        from killstata_econometrics_engine.research_fit import _BINDINGS
        gc.collect(); count = len(_BINDINGS)
        result = self.fit(); refs = [weakref.ref(result), weakref.ref(result.model)]
        self.assertEqual(len(_BINDINGS), count + 1)
        del result; gc.collect()
        self.assertTrue(all(ref() is None for ref in refs)); self.assertEqual(len(_BINDINGS), count)

    def test_public_import_does_not_load_scientific_dependencies(self):
        process = subprocess.run([sys.executable, "-c",
            "import sys; from killstata_econometrics_engine import fit_linearmodels_panel; "
            "assert callable(fit_linearmodels_panel); "
            "assert not {'numpy','pandas','linearmodels','statsmodels'} & sys.modules.keys()"], capture_output=True, text=True)
        self.assertEqual(process.returncode, 0, process.stderr)

    def test_drop_absorbed_tracks_final_native_design_without_changing_request(self):
        self.assertTrue(callable(getattr(engine, "fit_linearmodels_panel", None)))
        data = frame(False); data["invariant"] = data.index.get_level_values(0)
        exog = ["const", "x", "invariant"]
        native = PanelOLS(data.y, data[exog], entity_effects=True, drop_absorbed=True).fit()
        result = engine.fit_linearmodels_panel("y", exog, data, components=COMPONENTS,
            entity_effects=True, drop_absorbed=True)
        self.assertEqual(exog, ["const", "x", "invariant"])
        self.assertEqual(result.model.exog.vars, ["const", "x"])
        np.testing.assert_array_equal(result.params, native.params)
        np.testing.assert_array_equal(result.cov, native.cov)
        self.assertEqual(self.lookup(result)["input"], self.lookup(result)["used"])

    def test_evidence_failure_or_other_version_keeps_one_native_fit_unbound(self):
        from killstata_econometrics_engine import research_fit
        original_fit = PanelOLS.fit
        bad_masks = [("_not_null", np.ones(25, dtype=int)), ("_not_null", np.ones((25, 1), dtype=bool)),
                     ("_singleton_index", np.zeros(25, dtype=bool)), ("_singleton_index", [False] * 22)]
        for name, value in bad_masks:
            with self.subTest(name=name, shape=np.shape(value)):
                def altered(model, **kwargs):
                    result = original_fit(model, **kwargs); setattr(model, name, value); return result
                with patch.object(PanelOLS, "fit", side_effect=altered, autospec=True) as called:
                    result = self.fit()
                self.assertEqual(called.call_count, 1); self.assertEqual(result.nobs, 21)
                self.assertIs(type(result), PanelEffectsResults); self.assertIsNone(self.lookup(result))
        with patch.object(research_fit, "_panel_mathematics", side_effect=ValueError("projection absent")):
            result = self.fit()
        self.assertEqual(result.nobs, 21); self.assertIsNone(self.lookup(result))
        with patch("importlib.metadata.version", return_value="future"):
            result = self.fit()
        self.assertEqual(result.nobs, 21); self.assertIsNone(self.lookup(result))

    def test_composite_integer_ids_and_unnamed_index(self):
        data = frame(False); data["left"] = np.repeat(np.arange(5), 5); data["right"] = np.tile(np.arange(5), 5)
        data.index = data.index.set_names([None, None])
        components = [("left", "left", "b" * 64), ("right", "right", "c" * 64)]
        result = self.fit(data, components=components, singletons=True)
        self.assertEqual(self.lookup(result)["input"], engine.hash_row_identities(data, components=components))
        self.assertEqual(self.lookup(result)["input"], self.lookup(result)["used"])


if __name__ == "__main__":
    unittest.main()
