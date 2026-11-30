"""固定PF拟合的机械观测；不把库一致性当独立科学验收。"""

from copy import deepcopy
import importlib
import importlib.util
import json
import unittest
import warnings
from unittest.mock import patch

import numpy as np
import pandas as pd

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.managed_lineage import fingerprint_lineage


COMPONENTS = [("left_id", "A", "a" * 64), ("right_id", "B", "b" * 64)]


def specification(*, fixed=False, weighted=None, vcov=None):
    return {"dependent": "y", "explanatory": ["x"], "controls": ["z"],
            "sample": "合成夹具", "fixedEffects": ["group"] if fixed else [],
            "clusterBy": ["group"] if fixed else [], "inference": "只使用显式参数", "identification": "机械验证",
            "execution": {"version": 1, "reads": [{"name": "table", "inputName": "public.csv"}],
                          "steps": [], "data": "table", "model": {
                              "engine": "pyfixest.feols@0.60.0", "intercept": True,
                              "weights": None if weighted is None else {"column": "weight", "type": weighted},
                              "vcov": vcov or ("CRV1" if fixed else "iid"),
                              "ssc": {"k_adj": False, "k_fixef": "full", "G_adj": False, "G_df": "conventional"},
                              "fixef_rm": "singleton", "collin_tol": 1e-8}}}


def dataset():
    rng = np.random.default_rng(149)
    x, z = rng.normal(size=(2, 24))
    group = np.repeat(np.arange(6), 4)
    return pd.DataFrame({"y": 2*x - .7*z + group*.3 + rng.normal(scale=.1, size=24),
                         "x": x, "z": z, "group": group, "weight": np.repeat(2, 24),
                         "left_id": pd.Series([f"row:v2:{'a'*64}:{i+3}" for i in range(24)], dtype="string"),
                         "right_id": pd.Series([None if i % 3 == 0 else f"row:v2:{'b'*64}:{i+2}" for i in range(24)], dtype="string")})


class ManagedFitTests(unittest.TestCase):
    def api(self):
        name = "killstata_econometrics_engine.managed_fit"
        self.assertIsNotNone(importlib.util.find_spec(name), "missing fixed PF fit API")
        return importlib.import_module(name).fit_managed_feols

    def fit(self, data=None, spec=None, components=COMPONENTS):
        data = dataset() if data is None else data
        spec = specification() if spec is None else spec
        before, spec_before, declarations = data.copy(deep=True), deepcopy(spec), deepcopy(components)
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message=".*singleton fixed effect.*", category=UserWarning)
            warnings.filterwarnings("ignore", message="\n.*variables dropped due to multicollinearity.*", category=UserWarning)
            result, facts = self.api()(data, spec=spec, components=components)
        pd.testing.assert_frame_equal(data, before)
        self.assertEqual(spec, spec_before)
        self.assertEqual(components, declarations)
        self.assertEqual(facts, json.loads(json.dumps(facts, allow_nan=False)))
        return result, facts

    def rejected(self, data, spec=None, components=COMPONENTS):
        before = data.copy(deep=True)
        with self.assertRaises(EngineError) as caught:
            self.api()(data, spec=specification() if spec is None else spec, components=components)
        self.assertTrue(caught.exception.field)
        json.dumps(caught.exception.as_dict(), allow_nan=False)
        pd.testing.assert_frame_equal(data, before)
        return caught.exception

    def test_native_ols_parameters_and_complete_nullable_mapping(self):
        from pyfixest.estimation.models.feols_ import Feols

        data = dataset(); data.index = [7] * len(data)
        data.attrs = {"managed_execution": True, "matched": True}
        result, facts = self.fit(data)
        self.assertIs(type(result), Feols)
        self.assertEqual(facts["physical_count"], 24)
        self.assertEqual(facts["statistical_nobs"], 24)
        self.assertEqual(facts["expected"], facts["actual"])
        self.assertEqual(facts["actual"], fingerprint_lineage(data, components=COMPONENTS))
        self.assertEqual(facts["used_positions"], list(range(24)))
        self.assertEqual(facts["used_mapping"][0], [data.left_id.iloc[0], None])
        self.assertEqual(len(facts["input_mapping"]), 24)
        self.assertEqual(facts["parameters"]["model"], specification()["execution"]["model"])
        self.assertEqual(facts["inference"]["distribution"], "t")
        self.assertEqual(facts["inference"]["df"], result._df_t)
        beta = np.linalg.lstsq(np.column_stack([np.ones(24), data.x, data.z]), data.y, rcond=None)[0]
        np.testing.assert_allclose(result._beta_hat, beta, rtol=1e-12)
        self.assertNotIn("managed_execution", facts)

    def test_missing_singleton_used_rows_and_fweights_keep_physical_and_statistical_n(self):
        data = dataset(); data.index = ["same"] * 24
        data.iloc[1, data.columns.get_loc("y")] = np.nan
        data.iloc[22, data.columns.get_loc("group")] = 99
        result, facts = self.fit(data, specification(fixed=True, weighted="fweights"))
        positions = [i for i in range(24) if i not in (1, 22)]
        self.assertEqual(result._na_index, frozenset({1, 22}))
        self.assertEqual(result._data["ks_position"].tolist(), positions)
        self.assertEqual((result._N_rows, result._N), (22, 44))
        self.assertEqual((facts["physical_count"], facts["statistical_nobs"]), (22, 44))
        self.assertEqual(facts["used_positions"], positions)
        self.assertEqual(facts["dropped_positions"], [1, 22])
        self.assertEqual(facts["expected"], facts["actual"])
        self.assertEqual(facts["actual"], fingerprint_lineage(data.iloc[positions], components=COMPONENTS))
        self.assertEqual(facts["used_mapping"], [facts["input_mapping"][i] for i in positions])
        self.assertEqual(facts["extracted"]["clusters"]["counts"], {"ksv3": 6})

    def test_aweights_and_missing_weights_keep_original_type_and_n(self):
        data = dataset(); data["weight"] = np.linspace(.5, 2, len(data))
        data.loc[3, "weight"] = np.nan
        result, facts = self.fit(data, specification(weighted="aweights", vcov="HC1"))
        self.assertEqual(result._weights_type, "aweights")
        self.assertEqual(facts["statistical_nobs"], 23)
        self.assertEqual(facts["physical_count"], 23)
        self.assertEqual(facts["dropped_positions"], [3])
        np.testing.assert_array_equal(result._weights.ravel(), data.weight.drop(index=3))

    def test_original_column_names_never_become_executable_formula(self):
        changes = {"y": "结果 ~ + (`)", "x": "__import__('os').system('unexpected')", "z": "Intercept",
                   "group": "组\n + : `", "weight": "权 重 *"}
        data = dataset().rename(columns=changes)
        spec = specification(fixed=True, weighted="aweights")
        for key in ("dependent",): spec[key] = changes[spec[key]]
        for key in ("explanatory", "controls", "fixedEffects", "clusterBy"):
            spec[key] = [changes[c] for c in spec[key]]
        spec["execution"]["model"]["weights"]["column"] = changes["weight"]
        with patch("os.system", side_effect=AssertionError("column name executed")):
            result, facts = self.fit(data, spec)
        self.assertEqual(result._fml, "ksv0 ~ ksv1 + ksv2 | ksv3")
        self.assertEqual(facts["term_map"], [{"term": "ksv1", "column": changes["x"]}, {"term": "ksv2", "column": "Intercept"}])
        self.assertEqual(facts["parameters"]["fixedEffects"], [changes["group"]])
        self.assertEqual(facts["parameters"]["clusterBy"], [changes["group"]])
        self.assertEqual(len({entry["internal"] for entry in facts["column_map"]}), len(facts["column_map"]))

    def test_explicit_no_intercept_and_collinear_terms_are_observed(self):
        data = dataset(); data["z"] = data.x * 2
        spec = specification(); spec["execution"]["model"]["intercept"] = False
        result, facts = self.fit(data, spec)
        self.assertTrue(result._drop_intercept)
        self.assertFalse(facts["has_intercept"])
        self.assertEqual(facts["dropped_terms"], [{"term": "ksv2", "column": "z"}])
        self.assertEqual(facts["term_map"], [{"term": "ksv1", "column": "x"}])

    def test_bad_weights_really_reject_before_native_fit(self):
        for value in (0, -1, float("inf"), -float("inf"), "2", True, 1.5):
            with self.subTest(weight=repr(value)):
                data = dataset(); data["weight"] = [value] + [2] * 23
                with patch("pyfixest.feols", side_effect=AssertionError("invalid weights fitted")):
                    self.rejected(data, specification(weighted="fweights"))

    def test_wrong_source_identity_or_model_identity_column_really_rejects(self):
        data = dataset(); data.loc[0, "left_id"] = f"row:v2:{'b'*64}:3"
        with patch("pyfixest.feols", side_effect=AssertionError("bad source fitted")):
            self.rejected(data)
        spec = specification(); spec["explanatory"] = ["left_id"]
        self.rejected(dataset(), spec)

    def test_unknown_missing_incompatible_parameters_and_categorical_regressors_reject(self):
        variants = []
        for field, value in (("extra", True), ("engine", "pyfixest.feols@future"), ("intercept", 1),
                             ("vcov", "CRV1"), ("collin_tol", float("nan")), ("fixef_rm", "drop")):
            spec = specification(); spec["execution"]["model"][field] = value; variants.append(spec)
        spec = specification(); del spec["execution"]["model"]["intercept"]; variants.append(spec)
        spec = specification(fixed=True, vcov="HC2"); variants.append(spec)
        spec = specification(); spec["controls"] = ["x"]; variants.append(spec)
        for index, spec in enumerate(variants):
            with self.subTest(case=index), patch("pyfixest.feols", side_effect=AssertionError("bad options fitted")):
                self.rejected(dataset(), spec)
        data = dataset(); data["x"] = ["a", "b"] * 12
        self.rejected(data)

    def test_native_object_same_n_row_or_parameter_corruption_rejects(self):
        import pyfixest as pf
        native = pf.feols
        def corrupt_data(model): model._data.iloc[[0, 1]] = model._data.iloc[[1, 0]].to_numpy()
        def corrupt_y(model): model._Y_untransformed.iloc[0, 0] += 1
        def corrupt_n(model): model._N += 1
        def corrupt_ssc(model): model._ssc_dict["k_adj"] = True
        def corrupt_beta(model): model._beta_hat[0] += 1
        for corrupt in (corrupt_data, corrupt_y, corrupt_n, corrupt_ssc, corrupt_beta):
            with self.subTest(corruption=corrupt.__name__):
                def fit(*args, **kwargs):
                    model = native(*args, **kwargs); corrupt(model); return model
                with patch("pyfixest.feols", side_effect=fit):
                    self.rejected(dataset())

    def test_two_fixed_effects_match_the_explicit_native_formula(self):
        data = dataset(); data["year"] = np.tile(np.arange(2020, 2024), 6)
        spec = specification(fixed=True); spec["fixedEffects"] = ["group", "year"]
        result, facts = self.fit(data, spec)
        self.assertEqual(result._fml, "ksv0 ~ ksv1 + ksv2 | ksv3 + ksv4")
        self.assertEqual(result._fixef, "ksv3 + ksv4")
        self.assertEqual(facts["parameters"]["fixedEffects"], ["group", "year"])
        self.assertEqual(facts["extracted"]["fixed_effects"], ["ksv3", "ksv4"])
        self.assertEqual((facts["physical_count"], facts["statistical_nobs"]), (24, 24))
        self.assertEqual(facts["expected"], facts["actual"])

    def test_wrong_reordered_or_missing_native_fixed_effects_reject(self):
        import pyfixest as pf
        native = pf.feols
        data = dataset(); data["year"] = np.tile(np.arange(2020, 2024), 6)
        spec = specification(fixed=True); spec["fixedEffects"] = ["group", "year"]
        for fixed_effects in ("ksv3 + ksv5", "ksv4 + ksv3", "ksv3"):
            with self.subTest(fixed_effects=fixed_effects):
                def changed(*args, **kwargs):
                    model = native(*args, **kwargs); model._fixef = fixed_effects; return model
                with patch("pyfixest.feols", side_effect=changed):
                    self.rejected(data, spec)


if __name__ == "__main__":
    unittest.main()
