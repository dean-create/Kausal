"""固定PF拟合的机械观测；不把库一致性当独立科学验收。"""

from copy import deepcopy
from dataclasses import replace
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
                              "engine": "pyfixest.feols", "intercept": True,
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
        self.assertEqual(facts["inference"]["df"], result.variance_covariance.df_t)
        beta = np.linalg.lstsq(np.column_stack([np.ones(24), data.x, data.z]), data.y, rcond=None)[0]
        np.testing.assert_allclose(result._beta_hat, beta, rtol=1e-12)
        self.assertNotIn("managed_execution", facts)

    def test_legacy_and_versioned_feols_engine_identifiers(self):
        for engine_id in ("pyfixest.feols", "pyfixest.feols@0.60.0", "pyfixest.feols@0.70.0"):
            with self.subTest(engine=engine_id):
                spec = specification()
                spec["execution"]["model"]["engine"] = engine_id
                _, facts = self.fit(spec=spec)
                self.assertEqual(facts["parameters"]["model"]["engine"], engine_id)
                self.assertEqual(facts["library_version"], "0.70.0")
        for bad_engine in ("pyfixest.feols@0.59.0", "pyfixest.feols@0.70.1", "pyfixest.feols@0.71.0", "pyfixest.feols@1.0.0", "pyfixest.feols@99.0.0", "pyfixest.feols@future"):
            with self.subTest(bad_engine=bad_engine):
                spec = specification()
                spec["execution"]["model"]["engine"] = bad_engine
                self.rejected(dataset(), spec)

    def test_missing_singleton_used_rows_and_fweights_keep_physical_and_statistical_n(self):
        data = dataset(); data.index = ["same"] * 24
        data.iloc[1, data.columns.get_loc("y")] = np.nan
        data.iloc[22, data.columns.get_loc("group")] = 99
        result, facts = self.fit(data, specification(fixed=True, weighted="fweights"))
        positions = [i for i in range(24) if i not in (1, 22)]
        self.assertEqual(result.sample_info.dropped_row_index, frozenset({1, 22}))
        self.assertEqual(result._data["ks_position"].tolist(), positions)
        self.assertEqual((result.sample_info.n_rows, result.sample_info.n_obs), (22, 44))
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
        self.assertEqual(result.observation_weights.weights_type, "aweights")
        self.assertEqual(facts["statistical_nobs"], 23)
        self.assertEqual(facts["physical_count"], 23)
        self.assertEqual(facts["dropped_positions"], [3])
        np.testing.assert_array_equal(result.observation_weights.values.ravel(), data.weight.drop(index=3))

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
        self.assertTrue(result.options.drop_intercept)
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
        def corrupt_y(model):
            dep_bad = model.model_matrix.dependent.copy()
            dep_bad.iloc[0, 0] += 1
            model.model_matrix = replace(model.model_matrix, dependent=dep_bad)
        def corrupt_n(model): model.sample_info = replace(model.sample_info, n_obs=model.sample_info.n_obs + 1)
        def corrupt_ssc(model): model.options = replace(model.options, ssc=replace(model.options.ssc, k_adj=True))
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
        self.assertEqual(result.model.model_name, "ksv0 ~ ksv1 + ksv2 | ksv3 + ksv4")
        self.assertEqual(result.model.fixed_effects, ("ksv3", "ksv4"))
        self.assertEqual(facts["parameters"]["fixedEffects"], ["group", "year"])
        self.assertEqual(facts["extracted"]["fixed_effects"], ["ksv3", "ksv4"])
        self.assertEqual((facts["physical_count"], facts["statistical_nobs"]), (24, 24))
        self.assertEqual(facts["expected"], facts["actual"])

    def test_wrong_reordered_or_missing_native_fixed_effects_reject(self):
        import pyfixest as pf
        native = pf.feols
        data = dataset(); data["year"] = np.tile(np.arange(2020, 2024), 6)
        spec = specification(fixed=True); spec["fixedEffects"] = ["group", "year"]
        for fixed_effects in (("ksv3", "ksv5"), ("ksv4", "ksv3"), ("ksv3",)):
            with self.subTest(fixed_effects=fixed_effects):
                def changed(*args, **kwargs):
                    model = native(*args, **kwargs)
                    model.model = replace(model.model, fixed_effects=fixed_effects)
                    return model
                with patch("pyfixest.feols", side_effect=changed):
                    self.rejected(data, spec)

    def test_object_dtype_fixed_effects_and_clusters_including_na_succeed(self):
        data = dataset()
        data["group"] = data["group"].map(lambda v: f"grp_{v}").astype(object)
        data["year"] = pd.Series([2020 + (i % 4) for i in range(len(data))], dtype=object)
        # Set one row FE to None (mimicking .dta int+NA object column)
        data.loc[len(data) - 1, "year"] = None
        data["year"] = data["year"].astype(object)
        spec = specification(fixed=True)
        spec["fixedEffects"] = ["group", "year"]
        spec["clusterBy"] = ["group"]

        result, facts = self.fit(data, spec)
        self.assertEqual(str(data["group"].dtype), "object")
        self.assertEqual(str(data["year"].dtype), "object")
        self.assertEqual(facts["physical_count"], len(data) - 1)
        self.assertEqual(facts["dropped_positions"], [len(data) - 1])
        self.assertEqual(facts["expected"], facts["actual"])
        self.assertEqual(result.model.fixed_effects, ("ksv3", "ksv4"))

    def test_valid_float_and_bool_object_fe_cluster_succeed(self):
        data = dataset()
        data["group"] = pd.Series(
            [-0.0 if (i // 4) == 0 else (0.0 if (i // 4) == 1 else float(i // 4)) for i in range(len(data))],
            dtype=object,
        )
        data["flag_fe"] = pd.Series([True if i % 2 == 0 else False for i in range(len(data))], dtype=object)
        spec = specification(fixed=True)
        spec["fixedEffects"] = ["group", "flag_fe"]
        spec["clusterBy"] = ["group"]
        result, facts = self.fit(data, spec)
        self.assertEqual(facts["extracted"]["clusters"]["counts"], {"ksv3": 5})
        self.assertEqual(result.model.fixed_effects, ("ksv3", "ksv4"))

    def test_mixed_type_and_unhashable_object_fe_cluster_reject_invalid_argument(self):
        n = len(dataset())
        cases = [
            ("int+str", [2010 if i % 3 == 0 else ("2010" if i % 3 == 1 else 2011) for i in range(n)]),
            ("int+float", [2010 if i % 3 == 0 else (2010.0 if i % 3 == 1 else 2011) for i in range(n)]),
            ("bool+int", [True if i % 4 == 0 else (1 if i % 4 == 1 else (False if i % 4 == 2 else 0)) for i in range(n)]),
            ("bool+str", [True if i % 4 == 0 else ("True" if i % 4 == 1 else (False if i % 4 == 2 else "False")) for i in range(n)]),
            ("float+str", [1.5 if i % 3 == 0 else ("1.5" if i % 3 == 1 else 2.5) for i in range(n)]),
            ("dict", [{"k": i % 6} for i in range(n)]),
            ("list", [[i % 6] for i in range(n)]),
            ("set", [{i % 6} for i in range(n)]),
            ("ndarray", [np.array([i % 6]) for i in range(n)]),
        ]
        for label, vals in cases:
            with self.subTest(kind=label):
                data_fe = dataset()
                data_fe["group"] = pd.Series(vals, dtype=object)
                err_fe = self.rejected(data_fe, specification(fixed=True))
                self.assertEqual(err_fe.code, "INVALID_ARGUMENT")
                self.assertEqual(err_fe.field, "spec.fixedEffects")

                data_cl = dataset()
                data_cl["cl_bad"] = pd.Series(vals, dtype=object)
                spec_cl = specification(fixed=True)
                spec_cl["clusterBy"] = ["cl_bad"]
                err_cl = self.rejected(data_cl, spec_cl)
                self.assertEqual(err_cl.code, "INVALID_ARGUMENT")
                self.assertEqual(err_cl.field, "spec.clusterBy")


if __name__ == "__main__":
    unittest.main()
