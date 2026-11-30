"""固定参考数学核验；合成原结果声明与真实参考库/包外真值分开。"""
from copy import deepcopy
import importlib
import json
import math
from pathlib import Path
import unittest
from unittest.mock import patch
import uuid

import numpy as np
import pandas as pd
import statsmodels.api as sm

from killstata_econometrics_engine.data_changes import fingerprint_frame
from killstata_econometrics_engine.errors import EngineError
from test_result_schema import v2

VID = "11111111-1111-4111-8111-111111111111"


def fixture(*, beta=2.5, effects=False, intercept=True, cluster=False, corrected=False):
    n = 48
    units = np.repeat(np.arange(8), 6)
    years = np.tile(np.arange(6), 8)
    x = np.sin(np.arange(n) * .71) + years * .13 + units * .21
    noise = np.cos(np.arange(n) * 1.71) * .17
    y = beta * x + noise + (units * .8 + years * .4 if effects else (1.3 if intercept else 0))
    frame = pd.DataFrame({"y": y, "x": x, "unit": units, "year": years,
                          "row_id": pd.Series([f"row:v2:{'b'*64}:{i+2}" for i in range(n)], dtype="string")})
    columns = ["x"]
    design = frame[columns].copy()
    if effects:
        design = pd.concat([design, pd.get_dummies(frame.unit, prefix="u", drop_first=True, dtype=float),
                            pd.get_dummies(frame.year, prefix="t", drop_first=True, dtype=float)], axis=1)
        design.insert(0, "const", 1.)
    elif intercept:
        design.insert(0, "const", 1.)
    cov = "cluster" if cluster else "HC1"
    original = sm.OLS(y, design).fit(cov_type=cov, cov_kwds={"groups": units, "use_correction": corrected} if cluster else {}, use_t=True)
    indexes = [design.columns.get_loc("x")] if effects or not intercept else [0, design.columns.get_loc("x")]
    labels = ['"x"'] if effects or not intercept else ["Intercept", '"x"']
    term_map = [{"term": "ksv1", "column": "x"}] if effects or not intercept else [{"term": "Intercept", "column": None}, {"term": "ksv1", "column": "x"}]
    component = [("row_id", "p", "b"*64)]
    proof = fingerprint_frame(frame, components=component)
    ssc = {"k_adj": corrected if cluster else True, "k_fixef": "nonnested", "G_adj": corrected, "G_df": "min"}
    model = {"engine": "pyfixest.feols@0.60.0", "intercept": intercept, "weights": None, "vcov": "CRV1" if cluster else "HC1", "ssc": ssc, "fixef_rm": "none", "collin_tol": 1e-10}
    spec = {"dependent": "y", "explanatory": ["x"], "controls": [], "sample": "synthetic", "fixedEffects": ["unit", "year"] if effects else [], "clusterBy": ["unit"] if cluster else [], "inference": "explicit", "identification": "descriptive", "execution": {"version": 1, "reads": [{"name": "p", "inputName": "panel.csv"}], "steps": [], "data": "p", "model": model}}
    record = v2()
    coefficient = {"names": labels}
    for key, value in [("estimate", original.params), ("std_error", original.bse), ("t", original.tvalues), ("p", original.pvalues), ("ci_low", original.conf_int().iloc[:,0]), ("ci_high", original.conf_int().iloc[:,1])]:
        coefficient[key] = np.asarray(value)[indexes].tolist()
    df = float(getattr(original, "df_resid_inference", original.df_resid))
    record.update(library="pyfixest", library_version="0.60.0", model_class="Feols", dependent="y", spec="explicit", nobs=n, coefficients=coefficient,
                  vcov={"names": labels, "matrix": np.asarray(original.cov_params())[np.ix_(indexes,indexes)].tolist(), "type": "CRV" if cluster else "hetero", "detail": model["vcov"]},
                  fixed_effects=spec["fixedEffects"], clusters={"variables": spec["clusterBy"], "counts": {"unit": 8} if cluster else {}, "note": None},
                  sample={"nobs": n,"used_rows":n,"mask":[True]*n,"mask_note":None,"index":None},
                  inference={"distribution":"t","df":df,"ci_level":.95,"small_sample":{"df_k":len(indexes),"ssc":[[1.]]},"library_config":{"method":"feols","is_iv":False,"vcov_type":"CRV" if cluster else "hetero","vcov_detail":model["vcov"],"ssc":ssc}})
    source = {"workspaceId":str(uuid.uuid4()),"threadId":str(uuid.uuid4()),"turnId":"turn-original","runId":str(uuid.uuid4()),"specId":"1"*16,"specRevision":1,"codeSHA256":"a"*64,"resultSHA256":"c"*64,"specSHA256":"d"*64}
    record["identity"] = {"run_id":source["runId"],"spec_id":source["specId"],"spec_revision":1,"inputs":[{"source_ref":"p","content_sha256":"e"*64,"read_sha256":"f"*64}],"code_sha256":source["codeSHA256"]}
    record["analysis_sample"].update(count=n,identity_columns=["row_id"],ordered_hash=proof["lineage"]["ordered_hash"],set_hash=proof["lineage"]["set_hash"],source_refs=["p"])
    metadata={"source":source,"spec":spec,"sampleProof":proof,"preparedProof":proof,"components":component,"fit":{"library":"pyfixest","library_version":"0.60.0","entrypoint":"fit_managed_feols","parameters":{k:spec[k] for k in ("dependent","explanatory","controls","fixedEffects","clusterBy")}|{"model":model},"physical_count":n,"statistical_nobs":n,"term_map":term_map,"dropped_terms":[],"has_intercept":not effects and intercept}}
    return frame, metadata, record


class VerificationTests(unittest.TestCase):
    def api(self):
        file=Path(__file__).parents[1]/"src/killstata_econometrics_engine/verification.py"
        self.assertTrue(file.exists(), "fixed independent verifier is missing")
        return importlib.import_module("killstata_econometrics_engine.verification")

    def verify(self, fixture_data, checks=()):
        frame, metadata, record=fixture_data
        return self.api()._verify_frame(frame,metadata,record,verification_id=VID,checks=checks)

    def test_ols_hc1_and_no_intercept_compare_named_terms_and_inference(self):
        for intercept in (False, True):
            with self.subTest(intercept=intercept):
                frame, metadata, record=fixture(intercept=intercept)
                before=frame.copy(deep=True);before_meta=deepcopy(metadata);before_record=deepcopy(record)
                report=self.verify((frame,metadata,record), ("row_permutation","irrelevant_column","ols_scale"))
                self.assertEqual(report["executionOutcome"],"completed")
                self.assertTrue(all(i["status"]=="matched" for i in report["items"] if i["scope"] in ("coefficient","inference","invariant")))
                self.assertTrue(any("vcov" in i["name"] for i in report["items"]))
                self.assertNotIn("scientificallyPassed",report)
                pd.testing.assert_frame_equal(frame,before,check_exact=True)
                self.assertEqual(metadata,before_meta);self.assertEqual(record,before_record)

    def test_fe_cr0_matches_public_reference_and_relabel_preserves_partition(self):
        data=fixture(effects=True,cluster=True)
        report=self.verify(data,("row_permutation","entity_relabel","irrelevant_column","ols_scale"))
        self.assertTrue(all(i["status"]=="matched" for i in report["items"] if i["scope"] in ("coefficient","inference") ))
        invariants={i["name"]:i for i in report["items"] if i["scope"]=="invariant"}
        self.assertEqual(invariants["entity_relabel"]["status"],"matched")
        self.assertEqual(invariants["ols_scale"]["status"],"not_applicable")
        self.assertEqual(report["diagnostics"][0]["status"],"matched")

    def test_fe_ssc_difference_and_unknown_inference_are_not_false_passes(self):
        data=fixture(effects=True,cluster=True,corrected=True)
        report=self.verify(data)
        self.assertTrue(any(i["scope"]=="inference" and i["status"]=="different" for i in report["items"]))
        crv3_data=fixture(effects=True,cluster=True)
        crv3_data[1]["spec"]["execution"]["model"]["vcov"]="CRV3"
        crv3_data[2]["inference"]["library_config"]["vcov_detail"]="CRV3"
        crv3_report=self.verify(crv3_data)
        self.assertTrue(any(i["scope"]=="inference" and i["status"]=="not_comparable" for i in crv3_report["items"]))
        hc2_data=fixture(effects=False,cluster=False)
        hc2_data[1]["spec"]["execution"]["model"]["vcov"]="HC2"
        hc2_data[2]["inference"]["library_config"]["vcov_detail"]="HC2"
        hc2_report=self.verify(hc2_data)
        self.assertTrue(any(i["scope"]=="inference" and i["status"]=="not_comparable" for i in hc2_report["items"]))
        data[2]["inference"]["library_config"]=None
        report=self.verify(data)
        self.assertTrue(all(i["status"]!="matched" for i in report["items"] if i["scope"]=="inference"))

    def test_unknown_covariance_family_does_not_reuse_a_matching_detail_to_pass(self):
        data=fixture();data[2]["inference"]["library_config"]["vcov_type"]="HAC"
        report=self.verify(data)
        self.assertTrue(all(i["status"]!="matched" for i in report["items"] if i["scope"]=="inference"))

    def test_rank_absorption_and_disconnected_fe_do_not_silently_drop_targets(self):
        frame,meta,record=fixture(effects=True,cluster=True)
        frame["x"]=frame["unit"].astype(float)
        report=self.verify((frame,meta,record))
        self.assertEqual(report["diagnostics"][0]["status"],"different")
        self.assertTrue(all(i["status"]!="matched" for i in report["items"] if i["scope"]=="coefficient"))
        item=next(i for i in report["items"] if i["scope"]=="coefficient")
        self.assertIsNone(item["expected"]);self.assertEqual(item["observed"],record["coefficients"]["estimate"][0])
        frame,meta,record=fixture(effects=True,cluster=True)
        frame["year"]=frame["unit"]
        report=self.verify((frame,meta,record))
        self.assertEqual(report["diagnostics"][0]["status"],"matched")

    def test_different_truth_and_changed_original_numbers_cannot_get_matched(self):
        data=fixture(beta=-1.7)
        data[2]["coefficients"]["estimate"][-1]=2.5
        report=self.verify(data,("ols_scale",))
        self.assertTrue(any(i["scope"]=="coefficient" and i["status"]=="different" for i in report["items"]))
        data=fixture();data[2]["coefficients"]["names"][-1]='"different-column"'
        with self.assertRaises(EngineError):self.verify(data)

    def test_limits_unsupported_and_bad_request_cannot_invent_success(self):
        module=self.api(); raw=b"not a sample"
        for checks in (("reference",),("ols_scale","ols_scale"),("unknown",),"ols_scale"):
            with self.subTest(checks=checks),self.assertRaises(EngineError):
                module.verify_sample(raw,b"{}",expected_sample_sha256="a"*64,verification_id=VID,checks=checks)
        with self.assertRaises(EngineError):module.verify_sample(raw,b"{}",expected_sample_sha256="a"*64,verification_id="not-uuid")
        data=fixture();data[1]["spec"]["execution"]["model"]["weights"]={"column":"x","type":"aweights"}
        report=self.verify(data);self.assertEqual(report["executionOutcome"],"not_applicable")
        data=fixture();data[1]["spec"]["fixedEffects"]=["unit","year","other"]
        report=self.verify(data);self.assertEqual(report["executionOutcome"],"not_applicable")


    def test_exact_count_has_no_numeric_tolerance(self):
        report=self.verify(fixture())
        self.assertIsNone(next(i for i in report["items"] if i["name"]=="physical_count")["tolerance"])

    def test_unrun_requested_checks_are_explicit(self):
        frame,meta,record=fixture(effects=True,cluster=True)
        frame["x"]=frame["unit"].astype(float)
        report=self.verify((frame,meta,record),("row_permutation",))
        self.assertEqual(next(i for i in report["items"] if i["name"]=="row_permutation")["status"],"not_applicable")

    def test_resource_gate_precedes_dummy_allocation_and_reference_failures_are_bounded(self):
        module=self.api();frame,meta,_=fixture(effects=True)
        large=pd.concat([frame]*13,ignore_index=True);large["unit"]=np.repeat(np.arange(624//2),len(large)//(624//2))[:len(large)]
        large["unit"]=np.repeat(np.arange(624),1)[:len(large)]
        large_panel=pd.DataFrame({
            "y": np.sin(np.arange(624*4)*0.31),
            "x": np.cos(np.arange(624*4)*0.47)+np.tile(np.arange(4),624)*0.2,
            "unit": np.repeat(np.arange(624),4),
            "year": np.tile(np.arange(4),624),
        })
        roles={k:meta["spec"][k] for k in ("dependent","explanatory","controls","fixedEffects","clusterBy")}
        with patch.object(module.np,"eye",side_effect=AssertionError("must not allocate dummy")):
            design=module._design(large_panel,roles,meta["spec"]["execution"]["model"])
            self.assertIsNotNone(design);self.assertTrue(design["stable"]);self.assertEqual(design["rankD"],624+4-1)
        with patch.dict(module._POLICY,{"maxMatrixBytes":1024}), patch.object(module.np,"eye",side_effect=AssertionError("must not allocate dummy")):
            self.assertIsNone(module._design(large_panel,roles,meta["spec"]["execution"]["model"]))
        data=fixture()
        with patch.object(module.sm,"OLS",side_effect=ValueError("/private/path must not leak")):
            report=self.verify(data)
        self.assertEqual(report["executionOutcome"],"failed")
        self.assertNotIn("/private/path",json.dumps(report))

    def test_undefined_scale_statistics_remain_unknown_instead_of_claiming_a_difference(self):
        frame,meta,record=fixture();frame["y"]=0.0
        for key in ("estimate","std_error","ci_low","ci_high"):
            record["coefficients"][key]=[0.0]*len(record["coefficients"]["names"])
        for key in ("t","p"):
            record["coefficients"][key]=[None]*len(record["coefficients"]["names"])
        record["vcov"]["matrix"]=(np.zeros((2,2))).tolist()
        report=self.verify((frame,meta,record),("ols_scale",))
        self.assertEqual(next(i for i in report["items"] if i["name"]=="ols_scale")["status"],"unknown")

    def test_variant_error_preserves_baseline_and_marks_unrun_checks_without_swallowing_input_errors(self):
        module=self.api();data=fixture();original=module._reference;calls=[]
        def fail_second(*args):
            calls.append(1)
            if len(calls)==2:raise ValueError("/private/variant-input must not leak")
            return original(*args)
        checks=("row_permutation","ols_scale","entity_relabel")
        with patch.object(module,"_reference",side_effect=fail_second):
            report=self.verify(data,checks)
        self.assertEqual(len(calls),2);self.assertEqual(report["executionOutcome"],"failed")
        self.assertTrue(any(i["scope"]=="coefficient" and i["status"]=="matched" for i in report["items"]))
        items={i["name"]:i for i in report["items"] if i["scope"]=="invariant"}
        self.assertEqual(items["row_permutation"]["status"],"unknown")
        self.assertEqual(items["row_permutation"]["reason"],"variant_reference_execution_failed")
        for check in checks[1:]:self.assertEqual(items[check]["status"],"not_applicable")
        self.assertNotIn("/private/variant-input",json.dumps(report))
        with patch.object(module,"_invariant",side_effect=EngineError("INVALID_ARGUMENT","bad sample",field="sample")):
            with self.assertRaises(EngineError) as caught:self.verify(data,("row_permutation",))
        self.assertEqual(caught.exception.code,"INVALID_ARGUMENT")

    def test_constant_reference_mutant_cannot_pass_unit_scaling(self):
        module=self.api();original=module._reference
        def constant(*args):
            result=original(*args);result["beta"]=np.full_like(result["beta"],2.5);return result
        with patch.object(module,"_reference",side_effect=constant):
            report=self.verify(fixture(),("ols_scale",))
        self.assertEqual(next(i for i in report["items"] if i["name"]=="ols_scale")["status"],"different")

    def test_fwl_high_cardinality_fe_and_pyfixest_ssc_parity_without_importing_pyfixest(self):
        import ast
        from killstata_econometrics_engine.managed_fit import fit_managed_feols

        src=Path(__file__).parents[1]/"src/killstata_econometrics_engine/verification.py"
        tree=ast.parse(src.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node,ast.Import):
                self.assertFalse(any(alias.name.startswith("pyfixest") for alias in node.names))
            elif isinstance(node,ast.ImportFrom):
                self.assertFalse((node.module or "").startswith("pyfixest"))

        rng=np.random.default_rng(42)
        n_units,n_years=600,4
        n=n_units*n_years
        units=np.repeat(np.arange(n_units),n_years)
        years=np.tile(np.arange(n_years),n_units)
        fe_u=rng.normal(size=n_units)[units]
        fe_t=rng.normal(size=n_years)[years]
        x1=rng.normal(size=n)+0.4*fe_u+0.3*fe_t
        x2=rng.normal(size=n)-0.2*fe_u+0.5*fe_t
        y=2.2*x1-1.3*x2+fe_u+fe_t+rng.normal(scale=0.5,size=n)
        frame=pd.DataFrame({
            "y":y,"x1":x1,"x2":x2,"unit":units,"year":years,
            "row_id":pd.Series([f"row:v2:{'a'*64}:{i+1}" for i in range(n)],dtype="string"),
        })
        component=[("row_id","p","a"*64)]
        proof=fingerprint_frame(frame,components=component)
        combos=[
            (["unit"],[], "iid", {"k_adj":True,"k_fixef":"full","G_adj":False,"G_df":"min"}),
            (["unit","year"],[], "HC1", {"k_adj":True,"k_fixef":"full","G_adj":False,"G_df":"min"}),
            (["unit","year"],[], "iid", {"k_adj":False,"k_fixef":"none","G_adj":False,"G_df":"min"}),
            (["unit","year"],["unit"], "CRV1", {"k_adj":True,"k_fixef":"nonnested","G_adj":True,"G_df":"min"}),
            (["unit","year"],["unit","year"], "CRV1", {"k_adj":True,"k_fixef":"nonnested","G_adj":True,"G_df":"conventional"}),
            (["unit","year"],["unit","year"], "CRV1", {"k_adj":False,"k_fixef":"none","G_adj":False,"G_df":"min"}),
        ]
        for idx,(fe_cols,cl_cols,vcov,ssc) in enumerate(combos):
            with self.subTest(fe=fe_cols,cl=cl_cols,vcov=vcov,ssc=ssc):
                model={"engine":"pyfixest.feols@0.60.0","intercept":True,"weights":None,"vcov":vcov,"ssc":ssc,"fixef_rm":"none","collin_tol":1e-10}
                spec={"dependent":"y","explanatory":["x1","x2"],"controls":[],"sample":"balanced","fixedEffects":fe_cols,"clusterBy":cl_cols,"inference":"explicit","identification":"descriptive","execution":{"version":1,"reads":[{"name":"p","inputName":"panel.csv"}],"steps":[],"data":"p","model":model}}
                fit_obj,obs_fit=fit_managed_feols(frame,spec=spec,components=component)
                rec=deepcopy(obs_fit["extracted"])
                alias_to_orig={item["internal"]:item["original"] for item in obs_fit["column_map"]}
                names=["Intercept" if t["column"] is None else json.dumps(t["column"],ensure_ascii=False) for t in obs_fit["term_map"]]
                rec["coefficients"]["names"]=names
                rec["vcov"]["names"]=names
                rec["dependent"]=spec["dependent"]
                rec["fixed_effects"]=list(spec["fixedEffects"])
                rec["clusters"]={
                    "variables":list(spec["clusterBy"]),
                    "counts":{alias_to_orig.get(k,k):v for k,v in obs_fit["extracted"]["clusters"]["counts"].items()},
                    "note":obs_fit["extracted"]["clusters"]["note"],
                }
                rec["inference"]=deepcopy(obs_fit["inference"])
                rec["spec"]=json.dumps({k:spec[k] for k in ("dependent","explanatory","controls","fixedEffects","clusterBy")},ensure_ascii=False)
                source={"workspaceId":str(uuid.uuid4()),"threadId":str(uuid.uuid4()),"turnId":"t1","runId":str(uuid.uuid4()),"specId":"1"*16,"specRevision":1,"codeSHA256":"a"*64,"resultSHA256":"c"*64,"specSHA256":"d"*64}
                rec["identity"]={"run_id":source["runId"],"spec_id":source["specId"],"spec_revision":1,"inputs":[{"source_ref":"p","content_sha256":"e"*64,"read_sha256":"f"*64}],"code_sha256":source["codeSHA256"]}
                rec["analysis_sample"]={"count":n,"identity_columns":["row_id"],"ordered_hash":proof["lineage"]["ordered_hash"],"set_hash":proof["lineage"]["set_hash"],"source_refs":["p"]}
                meta={"source":source,"spec":spec,"sampleProof":proof,"preparedProof":proof,"components":component,"fit":obs_fit}
                report=self.verify((frame,meta,rec),("row_permutation","entity_relabel") if idx==3 else ())
                self.assertEqual(report["executionOutcome"],"completed")
                self.assertEqual(report["diagnostics"][0]["status"],"matched")
                self.assertTrue(all(i["status"]=="matched" for i in report["items"] if i["scope"] in ("identity","coefficient","inference","invariant")),report["items"])

    def test_disconnected_fe_dof_mismatch_and_negative_cgm_diagonal_are_safe(self):
        frame,meta,record=fixture(effects=True,cluster=False)
        frame["year"]=frame["unit"]
        report=self.verify((frame,meta,record))
        self.assertEqual(report["diagnostics"][0]["status"],"matched")
        self.assertEqual(report["diagnostics"][0]["details"]["rankD"],8)
        self.assertTrue(any(i["scope"]=="inference" and i["status"]=="not_comparable" and i["reason"]=="disconnected_fe_dof_not_equivalent" for i in report["items"]))

        module=self.api()
        frame2,meta2,rec2=fixture(effects=True,cluster=True,corrected=True)
        meta2["spec"]["clusterBy"]=["unit","year"]
        rec2["clusters"]={"variables":["unit","year"],"counts":{"unit":8,"year":6},"note":None}
        rec2["inference"]["df"]=5.0
        with patch.object(module.sw,"cov_cluster",side_effect=[np.array([[1.0]]),np.array([[1.0]]),np.array([[5.0]])]):
            rep2=self.verify((frame2,meta2,rec2))
        self.assertEqual(rep2["executionOutcome"],"completed")
        se_item=next(i for i in rep2["items"] if i["name"].startswith("std_error:"))
        self.assertEqual(se_item["status"],"unknown")
        self.assertEqual(se_item["reason"],"statistic_unavailable")

    def test_entity_relabel_preserves_non_range_index(self):
        frame,meta,record=fixture(effects=True,cluster=True)
        frame.index=[f"r{i}" for i in range(len(frame))]
        report=self.verify((frame,meta,record),("entity_relabel",))
        self.assertEqual(report["executionOutcome"],"completed")
        invariants={i["name"]:i for i in report["items"] if i["scope"]=="invariant"}
        self.assertEqual(invariants["entity_relabel"]["status"],"matched")

    def test_extreme_covariate_scale_normalizes_design_for_statsmodels_reference(self):
        import warnings
        from killstata_econometrics_engine.managed_fit import fit_managed_feols

        module=self.api()
        rng=np.random.default_rng(7)
        n=40
        u=rng.normal(size=n)
        u2=rng.normal(size=n)
        y=1.0+2.0*u-0.5*u2+rng.normal(scale=0.3,size=n)
        component=[("row_id","p","a"*64)]
        ssc={"k_adj":True,"k_fixef":"nonnested","G_adj":False,"G_df":"min"}
        model={"engine":"pyfixest.feols@0.60.0","intercept":True,"weights":None,"vcov":"HC1","ssc":ssc,"fixef_rm":"none","collin_tol":1e-10}

        # Exact unit-scale statsmodels OLS reference (u, u2 are O(1))
        base_1=sm.OLS(y,sm.add_constant(u)).fit(cov_type="HC1",use_t=True)
        base_2=sm.OLS(y,sm.add_constant(np.column_stack([u,u2]))).fit(cov_type="HC1",use_t=True)

        cases=[
            ("huge_1e15", ["x1"], {"x1": u*1e15}, np.array([1.0, 1e-15]), base_1, True),
            ("tiny_1e-15", ["x1"], {"x1": u*1e-15}, np.array([1.0, 1e15]), base_1, False),
            ("mixed_1e10_1e-10", ["x1","x2"], {"x1": u*1e10, "x2": u2*1e-10}, np.array([1.0, 1e-10, 1e10]), base_2, False),
        ]
        for tag, expl, cols, scale_vec, base_fit, use_pyfixest in cases:
            with self.subTest(tag=tag):
                frame=pd.DataFrame({"y":y, **cols, "row_id":pd.Series([f"row:v2:{'a'*64}:{i+1}" for i in range(n)],dtype="string")})
                roles={"dependent":"y","explanatory":expl,"controls":[],"fixedEffects":[],"clusterBy":[]}
                design=module._design(frame,roles,model)
                self.assertIsNotNone(design)
                self.assertTrue(design["stable"])
                with warnings.catch_warnings(record=True) as caught_ref:
                    warnings.simplefilter("always")
                    ref=module._reference(frame,roles,model,design)
                self.assertFalse(any("SingularMatrixWarning" in str(w.category) or "rank-deficient" in str(w.message).lower() for w in caught_ref), [str(w.message) for w in caught_ref])
                # In design["a"], columns are [*expl, const], whereas base_fit.params is [const, *expl]
                perm=list(range(1,len(expl)+1))+[0]
                exp_beta=np.asarray(base_fit.params,dtype=float)[perm]*scale_vec[perm]
                exp_se=np.asarray(base_fit.bse,dtype=float)[perm]*scale_vec[perm]
                self.assertTrue(np.allclose(ref["beta"],exp_beta,rtol=1e-8,atol=1e-10),(tag,ref["beta"],exp_beta))
                self.assertTrue(np.allclose(ref["se"],exp_se,rtol=1e-8,atol=1e-10),(tag,ref["se"],exp_se))

                if use_pyfixest:
                    proof=fingerprint_frame(frame,components=component)
                    spec={"dependent":"y","explanatory":expl,"controls":[],"sample":"balanced","fixedEffects":[],"clusterBy":[],"inference":"explicit","identification":"descriptive","execution":{"version":1,"reads":[{"name":"p","inputName":"panel.csv"}],"steps":[],"data":"p","model":model}}
                    _,obs_fit=fit_managed_feols(frame,spec=spec,components=component)
                    rec=deepcopy(obs_fit["extracted"])
                    names=["Intercept" if t["column"] is None else json.dumps(t["column"],ensure_ascii=False) for t in obs_fit["term_map"]]
                    rec["coefficients"]["names"]=names; rec["vcov"]["names"]=names
                    rec["dependent"]="y"; rec["fixed_effects"]=[]
                    rec["clusters"]={"variables":[],"counts":{},"note":None}
                    rec["inference"]=deepcopy(obs_fit["inference"])
                    rec["spec"]=json.dumps({k:spec[k] for k in ("dependent","explanatory","controls","fixedEffects","clusterBy")},ensure_ascii=False)
                    source={"workspaceId":str(uuid.uuid4()),"threadId":str(uuid.uuid4()),"turnId":"t1","runId":str(uuid.uuid4()),"specId":"1"*16,"specRevision":1,"codeSHA256":"a"*64,"resultSHA256":"c"*64,"specSHA256":"d"*64}
                    rec["identity"]={"run_id":source["runId"],"spec_id":source["specId"],"spec_revision":1,"inputs":[{"source_ref":"p","content_sha256":"e"*64,"read_sha256":"f"*64}],"code_sha256":source["codeSHA256"]}
                    rec["analysis_sample"]={"count":n,"identity_columns":["row_id"],"ordered_hash":proof["lineage"]["ordered_hash"],"set_hash":proof["lineage"]["set_hash"],"source_refs":["p"]}
                    meta={"source":source,"spec":spec,"sampleProof":proof,"preparedProof":proof,"components":component,"fit":obs_fit}
                    with warnings.catch_warnings(record=True) as caught_ver:
                        warnings.simplefilter("always")
                        report=self.verify((frame,meta,rec),("row_permutation","ols_scale"))
                    self.assertFalse(any("SingularMatrixWarning" in str(w.category) or "rank-deficient" in str(w.message).lower() for w in caught_ver), [str(w.message) for w in caught_ver])
                    self.assertEqual(report["executionOutcome"],"completed")
                    self.assertEqual(report["diagnostics"][0]["status"],"matched")
                    self.assertTrue(all(i["status"]=="matched" for i in report["items"] if i["scope"] in ("identity","coefficient","inference","invariant")),report["items"])

    def test_tier5_extreme_uniform_scale_1e_200_and_1e_160_design_and_reference(self):
        import warnings

        module=self.api()
        rng=np.random.default_rng(19)
        n_units,n_years=6,6
        n=n_units*n_years
        units=np.repeat(np.arange(n_units),n_years)
        years=np.tile(np.arange(n_years),n_units)
        u=rng.normal(size=n)+0.2*units+0.1*years
        u2=rng.normal(size=n)-0.1*units+0.2*years
        y=1.0+2.0*u-0.5*u2+0.3*units+0.2*years+rng.normal(scale=0.3,size=n)
        ssc={"k_adj":True,"k_fixef":"nonnested","G_adj":False,"G_df":"min"}
        model={"engine":"pyfixest.feols@0.60.0","intercept":True,"weights":None,"vcov":"HC1","ssc":ssc,"fixef_rm":"none","collin_tol":1e-10}

        for effects in (False,True):
            roles={"dependent":"y","explanatory":["x1","x2"],"controls":[],"fixedEffects":["unit","year"] if effects else [],"clusterBy":[]}
            df_base=pd.DataFrame({"y":y,"x1":u,"x2":u2,"unit":units,"year":years})
            d_base=module._design(df_base,roles,model)
            ref_base=module._reference(df_base,roles,model,d_base)
            for sc in (1e-200,1e160):
                with self.subTest(effects=effects,scale=sc):
                    df_sc=pd.DataFrame({"y":y,"x1":u*sc,"x2":u2*sc,"unit":units,"year":years})
                    with warnings.catch_warnings(record=True) as caught:
                        warnings.simplefilter("always")
                        d_sc=module._design(df_sc,roles,model)
                        ref_sc=module._reference(df_sc,roles,model,d_sc)
                    rw=[str(w.message) for w in caught if issubclass(w.category,RuntimeWarning)]
                    self.assertEqual(rw,[],(effects,sc,rw))
                    self.assertIsNotNone(d_sc)
                    self.assertTrue(d_sc["identified"],(effects,sc,d_sc))
                    self.assertTrue(d_sc["stable"],(effects,sc,d_sc))
                    exp_scale=np.array([1.0/sc,1.0/sc] if effects else [1.0/sc,1.0/sc,1.0])
                    self.assertTrue(np.allclose(ref_sc["beta"],ref_base["beta"]*exp_scale,rtol=1e-8,atol=0.0),(effects,sc,ref_sc["beta"],ref_base["beta"]*exp_scale))
                    self.assertTrue(np.allclose(ref_sc["se"],ref_base["se"]*exp_scale,rtol=1e-8,atol=0.0),(effects,sc,ref_sc["se"],ref_base["se"]*exp_scale))

    def test_tier5_r16_y_scaling_and_crv1_cov_overflow_comparable_inference(self):
        import warnings

        module=self.api()
        frame,meta,record=fixture(effects=True,cluster=True,corrected=True)
        base_model=meta["spec"]["execution"]["model"]

        # 1) Extreme y scaling at 1e-200 and 1e+160 across iid, HC1, CRV1
        for sc in (1e-200,1e160):
            for cl_cols,vcov in (([],"iid"),([],"HC1"),(["unit"],"CRV1")):
                with self.subTest(y_scale=sc,vcov=vcov):
                    roles={"dependent":"y","explanatory":["x"],"controls":[],"fixedEffects":["unit","year"],"clusterBy":cl_cols}
                    model={"engine":"pyfixest.feols@0.60.0","intercept":True,"weights":None,"vcov":vcov,"ssc":base_model["ssc"],"fixef_rm":"none","collin_tol":1e-10}
                    df_base=frame.copy()
                    r_base=module._reference(df_base,roles,model,module._design(df_base,roles,model))
                    df_sc=frame.copy()
                    df_sc["y"]=df_sc["y"]*sc
                    with warnings.catch_warnings(record=True) as caught:
                        warnings.simplefilter("always")
                        d_sc=module._design(df_sc,roles,model)
                        r_sc=module._reference(df_sc,roles,model,d_sc)
                    rw=[str(w.message) for w in caught if issubclass(w.category,RuntimeWarning)]
                    self.assertEqual(rw,[],(sc,vcov,rw))
                    self.assertTrue(np.allclose(r_sc["beta"],r_base["beta"]*sc,rtol=1e-8,atol=0.0),(sc,vcov))
                    self.assertTrue(np.allclose(r_sc["se"],r_base["se"]*sc,rtol=1e-8,atol=0.0),(sc,vcov))
                    self.assertTrue(np.allclose(r_sc["t"],r_base["t"],rtol=1e-8,atol=0.0),(sc,vcov))
                    self.assertTrue(np.allclose(r_sc["p"],r_base["p"],rtol=1e-8,atol=1e-12),(sc,vcov))

        # 2) _verify_frame end-to-end when y, x ~ 1e+160 (Intercept cov overflows to None) and mixed y~1, x~1e-160 CR0 & CRV1 (x cov overflows to None, se/t/p/ci finite)
        f_ols,m_ols,r_ols=fixture(effects=False,intercept=True,cluster=False)
        f_cr0,m_cr0,r_cr0=fixture(effects=True,cluster=True,corrected=False)
        f_crv1,m_crv1,r_crv1=fixture(effects=False,intercept=True,cluster=True,corrected=True)
        for tag,df_0,m_0,r_0,y_sc,x_sc,scale_vec in (
            ("ols_1e160",f_ols,m_ols,r_ols,1e160,1e160,np.array([1e160,1.0])),
            ("mixed_cr0_1e-160",f_cr0,m_cr0,r_cr0,1.0,1e-160,np.array([1e160])),
            ("mixed_crv1_1e-160",f_crv1,m_crv1,r_crv1,1.0,1e-160,np.array([1.0,1e160])),
        ):
            with self.subTest(tag=tag):
                df_t=df_0.copy()
                df_t["y"]=df_t["y"]*y_sc
                df_t["x"]=df_t["x"]*x_sc
                meta_t=deepcopy(m_0)
                rec_t=deepcopy(r_0)
                for k in ("estimate","std_error","ci_low","ci_high"):
                    rec_t["coefficients"][k]=(np.asarray(rec_t["coefficients"][k],dtype=float)*scale_vec).tolist()
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    rep=module._verify_frame(df_t,meta_t,rec_t,verification_id=str(uuid.uuid4()),checks=("row_permutation","irrelevant_column"))
                rw=[str(w.message) for w in caught if issubclass(w.category,RuntimeWarning)]
                self.assertEqual(rw,[],(tag,rw))
                self.assertEqual(rep["executionOutcome"],"completed")
                for item in rep["items"]:
                    if item["name"].startswith("vcov:"):
                        self.assertEqual(item["status"],"not_comparable",(tag,item))
                        self.assertEqual(item["reason"],"statistic_unavailable",(tag,item))
                    else:
                        self.assertEqual(item["status"],"matched",(tag,item))

    def test_tier5_r17_partial_overflow_invariant_returns_unknown(self):
        import warnings

        module=self.api()
        rng=np.random.default_rng(77)
        n=48
        x1=rng.normal(size=n)
        x2=rng.normal(size=n)
        y=1.5+2.0*x1-0.5*x2+rng.normal(scale=0.25,size=n)
        frame=pd.DataFrame({
            "y":y*1e160,"x1":x1,"x2":x2*1e-160,
            "row_id":pd.Series([f"row:v2:{'a'*64}:{i+1}" for i in range(n)],dtype="string"),
        })
        component=[("row_id","p","a"*64)]
        proof=fingerprint_frame(frame,components=component)
        ssc={"k_adj":True,"k_fixef":"nonnested","G_adj":False,"G_df":"min"}
        model={"engine":"pyfixest.feols@0.60.0","intercept":True,"weights":None,"vcov":"HC1","ssc":ssc,"fixef_rm":"none","collin_tol":1e-10}
        spec={"dependent":"y","explanatory":["x1","x2"],"controls":[],"sample":"balanced","fixedEffects":[],"clusterBy":[],"inference":"explicit","identification":"descriptive","execution":{"version":1,"reads":[{"name":"p","inputName":"panel.csv"}],"steps":[],"data":"p","model":model}}
        rec=v2()
        names=["Intercept",'"x1"','"x2"']
        rec.update(
            library="pyfixest",library_version="0.60.0",model_class="Feols",dependent="y",spec="explicit",nobs=n,
            coefficients={"names":names,"estimate":[1.5e160,2.0,0.0],"std_error":[0.1e160,0.1,0.1],"t":[15.0,20.0,0.0],"p":[0.0,0.0,1.0],"ci_low":[1.3e160,1.8,-0.2],"ci_high":[1.7e160,2.2,0.2]},
            vcov={"names":names,"matrix":np.eye(3).tolist(),"type":"hetero","detail":"HC1"},
            fixed_effects=[],clusters={"variables":[],"counts":{},"note":None},
            sample={"nobs":n,"used_rows":n,"mask":[True]*n,"mask_note":None,"index":None},
            inference={"distribution":"t","df":float(n-3),"ci_level":0.95,"small_sample":{"df_k":3,"ssc":[[1.0]]},"library_config":{"method":"feols","is_iv":False,"vcov_type":"hetero","vcov_detail":"HC1","ssc":ssc}},
        )
        source={"workspaceId":str(uuid.uuid4()),"threadId":str(uuid.uuid4()),"turnId":"t1","runId":str(uuid.uuid4()),"specId":"1"*16,"specRevision":1,"codeSHA256":"a"*64,"resultSHA256":"c"*64,"specSHA256":"d"*64}
        rec["identity"]={"run_id":source["runId"],"spec_id":source["specId"],"spec_revision":1,"inputs":[{"source_ref":"p","content_sha256":"e"*64,"read_sha256":"f"*64}],"code_sha256":source["codeSHA256"]}
        rec["analysis_sample"]={"count":n,"identity_columns":["row_id"],"ordered_hash":proof["lineage"]["ordered_hash"],"set_hash":proof["lineage"]["set_hash"],"source_refs":["p"]}
        meta={"source":source,"spec":spec,"sampleProof":proof,"preparedProof":proof,"components":component,"fit":{"library":"pyfixest","library_version":"0.60.0","entrypoint":"fit_managed_feols","parameters":{k:spec[k] for k in ("dependent","explanatory","controls","fixedEffects","clusterBy")}|{"model":model},"physical_count":n,"statistical_nobs":n,"term_map":[{"term":"Intercept","column":None},{"term":"ksv1","column":"x1"},{"term":"ksv2","column":"x2"}],"dropped_terms":[],"has_intercept":True}}
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            report=module._verify_frame(frame,meta,rec,verification_id=VID,checks=("row_permutation","irrelevant_column","ols_scale"))
        rw=[str(w.message) for w in caught if issubclass(w.category,RuntimeWarning)]
        self.assertEqual(rw,[],rw)
        self.assertEqual(report["executionOutcome"],"completed")
        for cname in ("row_permutation","irrelevant_column","ols_scale"):
            inv=next(i for i in report["items"] if i["name"]==cname)
            self.assertEqual(inv["status"],"unknown",(cname,inv))
            self.assertEqual(inv["reason"],"reference_test_statistics_unavailable",(cname,inv))

    def test_tier5_r19_ldexp_clamp_at_2_pow_1023_and_1e308(self):
        import warnings

        module=self.api()
        rng=np.random.default_rng(1901)
        n_units,n_years=6,6
        n=n_units*n_years
        units=np.repeat(np.arange(n_units),n_years)
        years=np.tile(np.arange(n_years),n_units)
        vals=np.where(np.arange(n)%2==0,1e308,-1e308)+rng.normal(scale=1e305,size=n)*0.0
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            demeaned,rank_d,n_comp,ortho_ok=module._fwl_demean(vals[:,None],[units,years],[n_units,n_years])
        rw=[str(w.message) for w in caught if issubclass(w.category,RuntimeWarning)]
        self.assertEqual(rw,[],rw)
        self.assertTrue(ortho_ok)
        self.assertEqual(n_comp,1)
        self.assertEqual(rank_d,n_units+n_years-1)
        self.assertTrue(np.isfinite(demeaned).all())

        frame,meta,record=fixture(effects=True,cluster=True)
        frame["y"]=1e308*(0.45*frame["x"]+0.3*np.sin(np.arange(len(frame))*1.3))
        self.assertGreaterEqual(float(np.max(np.abs(frame["y"]))),2**1023)
        with warnings.catch_warnings(record=True) as caught2:
            warnings.simplefilter("always")
            rep=self.verify((frame,meta,record),("row_permutation","entity_relabel","irrelevant_column"))
        rw2=[str(w.message) for w in caught2 if issubclass(w.category,RuntimeWarning)]
        self.assertEqual(rw2,[],rw2)
        self.assertEqual(rep["executionOutcome"],"completed")
        for cname in ("row_permutation","entity_relabel","irrelevant_column"):
            self.assertEqual(next(i for i in rep["items"] if i["name"]==cname)["status"],"matched",rep["items"])

    def test_tier5_r20_1e308_regressor_fnorm_and_absorption_no_false_rank_deficiency(self):
        import warnings

        rng=np.random.default_rng(2001)
        for tag,effects,x_scale,asym in (
            ("ols_1e308",False,1e308,False),
            ("fe_1p7e308",True,1.7e308,False),
            ("fe_asym_1p5e308",True,1.5e308,True),
        ):
            with self.subTest(tag=tag):
                frame,meta,record=fixture(effects=effects,cluster=effects)
                n=len(frame)
                if asym:
                    x_raw=np.where(np.arange(n)%5==0,1.0,np.where(np.arange(n)%5==1,-1.0,-0.93))
                else:
                    x_raw=np.where(np.arange(n)%2==0,1.0,-1.0)+0.1*np.sin(np.arange(n)*0.7)
                    x_raw=x_raw/float(np.max(np.abs(x_raw)))
                frame["x"]=x_raw*x_scale
                y_raw=2.0*x_raw+0.3*frame["unit"]+0.2*frame["year"]+rng.normal(scale=0.05,size=n)
                frame["y"]=(y_raw/float(np.max(np.abs(y_raw))))*0.5e308
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    rep=self.verify((frame,meta,record),("row_permutation","entity_relabel","irrelevant_column") if effects else ("row_permutation","irrelevant_column"))
                rw=[str(w.message) for w in caught if issubclass(w.category,RuntimeWarning)]
                self.assertEqual(rw,[],(tag,rw))
                self.assertEqual(rep["executionOutcome"],"completed",(tag,rep))
                self.assertEqual(rep["diagnostics"][0]["status"],"matched",(tag,rep["diagnostics"]))
                coef_item=next(i for i in rep["items"] if i["name"]=='coefficient:"x"')
                self.assertIsNotNone(coef_item["expected"],(tag,coef_item))
                self.assertTrue(math.isfinite(coef_item["expected"]) and abs(coef_item["expected"])>0.1,(tag,coef_item))

        # True absorbed 1e308 regressor must STILL be rejected as rank_deficient
        frame_abs,meta_abs,rec_abs=fixture(effects=True,cluster=True)
        frame_abs["x"]=(frame_abs["unit"].to_numpy(dtype=float)-3.5)/3.5*1e308
        with warnings.catch_warnings(record=True) as caught_abs:
            warnings.simplefilter("always")
            rep_abs=self.verify((frame_abs,meta_abs,rec_abs))
        rw_abs=[str(w.message) for w in caught_abs if issubclass(w.category,RuntimeWarning)]
        self.assertEqual(rw_abs,[],rw_abs)
        self.assertEqual(rep_abs["diagnostics"][0]["status"],"different")
        self.assertEqual(rep_abs["diagnostics"][0]["reason"],"rank_deficient")

    def test_tier5_r21_scale_ratio_ldexp_zero_and_nonfinite_no_zerodiv(self):
        import warnings

        module=self.api()
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            self.assertEqual(module._scale_ratio_ldexp(1.0,0,0.0,1.0),math.inf)
            self.assertEqual(module._scale_ratio_ldexp(-1.0,0,1.0,0.0),-math.inf)
            self.assertEqual(module._scale_ratio_ldexp(1.0,0,1.0,1.0,0.0),math.inf)
            self.assertEqual(module._scale_ratio_ldexp(math.inf,0,2.0**-1023,1e-10),math.inf)
            self.assertTrue(math.isnan(module._scale_ratio_ldexp(1.0,-2000,0.0,1.0)))
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category,RuntimeWarning)],[])


if __name__=="__main__":unittest.main()
