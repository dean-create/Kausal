"""Five bounded public synthetic fits; object observation, not provenance acceptance."""
from __future__ import annotations

import json
from pathlib import Path
import traceback
import warnings

import numpy as np
import pandas as pd
import statsmodels.api as sm
import statsmodels.formula.api as smf
from linearmodels.panel import PanelOLS
import pyfixest as pf


ROOT = Path(__file__).resolve().parent
ROWS = []
FITS = 0


def finite_list(value):
    if value is None:
        return None
    return np.asarray(value).tolist()


def base():
    rng = np.random.default_rng(20261114)
    d = pd.DataFrame({"source_position": np.arange(1, 26),
                      "g": np.r_[np.repeat(np.arange(6), 4), 6],
                      "t": np.r_[np.tile(np.arange(4), 6), 0]})
    d["rid"] = [f"R{i:03d}" for i in d.source_position]
    d["x"] = rng.normal(size=len(d))
    d["y"] = .7 * d.x + .4 * d.g + rng.normal(size=len(d))
    d["frequency"] = 2
    d.loc[0, "y"] = np.nan
    d.loc[7, "x"] = np.nan
    # Source positions 1 and 2 deliberately share a panel key; only R001 is missing.
    d.loc[1, "t"] = 0
    d = d.iloc[::-1].copy()
    d.index = [int(p) // 2 for p in d.source_position]
    return d


def run(name, fn):
    global FITS
    FITS += 1
    print(json.dumps({"event": "start", "case": name, "fit_number": FITS}), flush=True)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        try:
            result = fn()
            record = {"case": name, "status": "observed", **result}
        except Exception as error:
            record = {"case": name, "status": "error", "type": type(error).__name__,
                      "message": str(error), "traceback": traceback.format_exc()}
        record["warnings"] = [{"category": type(w.message).__name__, "message": str(w.message)} for w in caught]
    ROWS.append(record)
    print(json.dumps(record, ensure_ascii=False, allow_nan=False), flush=True)


def statsmodels_formula():
    d = base()
    input_ids = d.rid.tolist()
    oracle = d.loc[d.source_position.ne(1) & d.source_position.ne(8)]
    r = smf.ols("y ~ x", data=d).fit()
    md = r.model.data
    missing = list(md.missing_row_idx)
    keep = np.ones(len(d), dtype=bool); keep[missing] = False
    mapped = d.iloc[np.flatnonzero(keep)]
    observed_ids = mapped.rid.tolist()
    same_input_reference = md.frame is d
    first_id = md.frame.rid.iloc[0]
    d.loc[d.rid.eq(first_id), "rid"] = "MUTATED_AFTER_FIT"
    return {"input_ids": input_ids, "oracle_ids": oracle.rid.tolist(), "nobs": r.nobs,
            "row_labels": list(md.row_labels), "row_labels_unique": md.row_labels.is_unique,
            "missing_row_idx": missing, "frame_has_rid": "rid" in md.frame,
            "frame_is_input_reference": same_input_reference,
            "frame_rid_after_caller_mutation": md.frame.rid.iloc[0],
            "used_ids_from_call_time_position_snapshot": observed_ids,
            "position_ids_equal_manual_oracle": observed_ids == oracle.rid.tolist(),
            "endog_equals_oracle_y_exactly": bool(np.array_equal(r.model.endog, oracle.y.to_numpy())),
            "exog_x_equals_oracle_x_exactly": bool(np.array_equal(r.model.exog[:, 1], oracle.x.to_numpy())),
            "design_orig_exog_columns": list(md.orig_exog.columns),
            "posthoc_provenance": "unknown: duplicate row labels and mutable frame cannot authenticate call-time source"}


def statsmodels_array():
    d = base().reset_index(drop=True)
    oracle = d.loc[d.source_position.ne(1) & d.source_position.ne(8)]
    r = sm.OLS(d.y.to_numpy(), sm.add_constant(d.x.to_numpy()), missing="drop").fit()
    md = r.model.data
    return {"input_ids": d.rid.tolist(), "oracle_ids": oracle.rid.tolist(), "nobs": r.nobs,
            "row_labels": finite_list(md.row_labels), "missing_row_idx": list(md.missing_row_idx),
            "has_frame": hasattr(md, "frame"), "orig_exog_type": type(md.orig_exog).__name__,
            "orig_exog_shape": list(md.orig_exog.shape),
            "endog_equals_oracle_y_exactly": bool(np.array_equal(r.model.endog, oracle.y.to_numpy())),
            "posthoc_source_identity": "unknown: neither array nor model retains the extra rid column"}


def linearmodels_panel():
    d = base().set_index(["g", "t"])
    oracle = d.loc[~d.source_position.isin([1, 8, 25])]
    r = PanelOLS(d.y, d[["x"]], entity_effects=True, singletons=False).fit()
    m = r.model
    nonmissing_positions = np.flatnonzero(m.not_null)
    nonmissing = d.iloc[nonmissing_positions]
    singleton = m._singleton_index
    mapped = nonmissing.iloc[np.flatnonzero(~singleton)] if singleton is not None else nonmissing
    label_flags = d.index.isin(m.dependent.index)
    return {"input_ids": d.rid.tolist(), "oracle_ids": oracle.rid.tolist(), "nobs": r.nobs,
            "input_panel_index_unique": d.index.is_unique, "original_index": [list(v) for v in m._original_index],
            "not_null": finite_list(m.not_null), "not_null_shape": list(m.not_null.shape),
            "not_null_true_count": int(m.not_null.sum()),
            "singleton_index": finite_list(singleton),
            "singleton_index_shape": list(singleton.shape) if singleton is not None else None,
            "dependent_index": [list(v) for v in m.dependent.index],
            "dependent_columns": list(m.dependent.dataframe.columns),
            "dependent_has_rid": "rid" in m.dependent.dataframe,
            "used_ids_from_composed_call_time_positions": mapped.rid.tolist(),
            "position_ids_equal_manual_oracle": mapped.rid.tolist() == oracle.rid.tolist(),
            "dependent_values_equal_oracle_y_exactly": bool(np.array_equal(m.dependent.values2d[:, 0], oracle.y.to_numpy())),
            "index_membership_count": int(label_flags.sum()),
            "index_membership_ids": d.iloc[np.flatnonzero(label_flags)].rid.tolist(),
            "posthoc_provenance": "unknown: dependent only stores y and panel labels; needs bound input row snapshot"}


def pyfixest_fe(frequency=False):
    d = base().reset_index(drop=True) if frequency else base()
    oracle = d.loc[~d.source_position.isin([1, 8, 25])]
    options = {"weights": "frequency", "weights_type": "fweights"} if frequency else {}
    m = pf.feols("y ~ x | g", data=d, vcov="iid", **options)
    stored = m._data
    actual_ids = stored.rid.tolist()
    return {"input_ids": d.rid.tolist(), "input_index": list(d.index),
            "oracle_ids": oracle.rid.tolist(), "N": int(m._N), "N_rows": int(m._N_rows),
            "weights_type": m._weights_type, "weights_shape": list(m._weights.shape),
            "weights_sum": float(m._weights.sum()), "data_shape": list(stored.shape),
            "data_index": list(stored.index), "data_columns": list(stored.columns),
            "Y_shape": list(m._Y.shape), "Y_index": list(m._Y.index),
            "na_index": sorted(int(v) for v in m._na_index),
            "used_ids_from_model_data": actual_ids,
            "data_ids_equal_manual_oracle": actual_ids == oracle.rid.tolist(),
            "data_index_equals_Y_index": stored.index.equals(m._Y.index),
            "Y_values_equal_oracle_y_exactly": bool(np.array_equal(m._Y.iloc[:, 0].to_numpy(), oracle.y.to_numpy())),
            "posthoc_provenance": "library-extracted identity declaration only; no source authentication"}


run("statsmodels_formula_duplicate_index_missing", statsmodels_formula)
run("statsmodels_array_reset_index_missing", statsmodels_array)
run("linearmodels_panel_missing_singletons_false_duplicate_key", linearmodels_panel)
run("pyfixest_fe_missing_singleton_duplicate_index", pyfixest_fe)
run("pyfixest_fe_fweights_missing_singleton_reset_index", lambda: pyfixest_fe(True))
summary = {"fits_attempted": FITS, "observed": sum(r["status"] == "observed" for r in ROWS),
           "errors": sum(r["status"] == "error" for r in ROWS),
           "provider_requests": 0, "cli_calls": 0, "private_excel_reads": 0, "cases": ROWS}
(ROOT / "observations.json").write_text(json.dumps(summary, ensure_ascii=False, allow_nan=False, indent=2) + "\n")
print(json.dumps({"event": "summary", **{k: v for k, v in summary.items() if k != "cases"}}), flush=True)
