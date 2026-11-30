"""Sixth and final fit: correct only the observation's ndarray/DataFrame assumption."""
import json
from pathlib import Path
import traceback
import warnings
import numpy as np
import pandas as pd
import pyfixest as pf

out = Path(__file__).resolve().parent
rng = np.random.default_rng(20261114)
d = pd.DataFrame({"source_position": np.arange(1, 26),
                  "g": np.r_[np.repeat(np.arange(6), 4), 6],
                  "t": np.r_[np.tile(np.arange(4), 6), 0]})
d["rid"] = [f"R{i:03d}" for i in d.source_position]
d["x"] = rng.normal(size=len(d)); d["y"] = .7 * d.x + .4 * d.g + rng.normal(size=len(d))
d["frequency"] = 2; d.loc[0, "y"] = np.nan; d.loc[7, "x"] = np.nan; d.loc[1, "t"] = 0
d = d.iloc[::-1].copy().reset_index(drop=True)
oracle = d.loc[~d.source_position.isin([1, 8, 25])].copy()
with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("always")
    try:
        m = pf.feols("y ~ x | g", data=d, vcov="iid", weights="frequency", weights_type="fweights")
        stored = m._data
        raw_y = getattr(m, "_Y_untransformed", None)
        record = {"case": "sixth_final_pyfixest_fweights_missing_singleton_reset_index", "status": "observed",
                  "input_ids": d.rid.tolist(), "oracle_ids": oracle.rid.tolist(),
                  "N": int(m._N), "N_rows": int(m._N_rows), "weights_type": m._weights_type,
                  "weights_shape": list(m._weights.shape), "weights_sum": float(m._weights.sum()),
                  "data_shape": list(stored.shape), "data_index": list(stored.index),
                  "data_columns": list(stored.columns), "used_ids_from_model_data": stored.rid.tolist(),
                  "data_ids_equal_manual_oracle": stored.rid.tolist() == oracle.rid.tolist(),
                  "data_values_equal_oracle_y_exactly": bool(np.array_equal(stored.y.to_numpy(), oracle.y.to_numpy())),
                  "Y_type": type(m._Y).__name__, "Y_shape": list(m._Y.shape),
                  "Y_untransformed_type": type(raw_y).__name__, "Y_untransformed_shape": list(raw_y.shape) if raw_y is not None else None,
                  "Y_untransformed_index": list(raw_y.index) if hasattr(raw_y, "index") else None,
                  "Y_untransformed_equals_oracle_y_exactly": bool(np.array_equal(np.asarray(raw_y).ravel(), oracle.y.to_numpy())),
                  "na_index": sorted(int(v) for v in m._na_index),
                  "identity_status": "library-extracted declaration; no managed source authentication"}
    except Exception as error:
        record = {"case": "sixth_final_pyfixest_fweights_missing_singleton_reset_index", "status": "error",
                  "type": type(error).__name__, "message": str(error), "traceback": traceback.format_exc()}
    record["warnings"] = [{"category": type(w.message).__name__, "message": str(w.message)} for w in caught]
(out / "observation-sixth.json").write_text(json.dumps(record, ensure_ascii=False, allow_nan=False, indent=2) + "\n")
print(json.dumps(record, ensure_ascii=False, allow_nan=False))
