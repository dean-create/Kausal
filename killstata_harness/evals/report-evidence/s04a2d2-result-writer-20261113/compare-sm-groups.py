"""同一合成SM对象在分组修复前后的数学字段与CSV逐字节比较。"""
from pathlib import Path
import hashlib
import importlib.util
import json
import sys

import numpy as np
import pandas as pd
import statsmodels.formula.api as smf

root = Path(__file__).parent
sys.path.insert(0, str(root / "tests"))
from test_result_metadata_statsmodels_groups import panel
from killstata_econometrics_engine.research import save_result

spec = importlib.util.spec_from_file_location("killstata_econometrics_engine._before_sm_groups",
                                             root / "before-sm-groups/src/killstata_econometrics_engine/save_result.py")
old = importlib.util.module_from_spec(spec); spec.loader.exec_module(old)
data = panel(); nan = data.unit_id.to_numpy(dtype=float); nan[0] = np.nan
out = root / "sm-groups-comparison"; out.mkdir()
reports = []
for name, groups in (("oneway", data.unit_id), ("twoway", data[["unit_id", "year"]]), ("nan", nan)):
    model = smf.ols("y ~ x", data).fit(cov_type="cluster", cov_kwds={"groups": groups}, use_t=True)
    original_groups = model.cov_kwds["groups"]; groups_before = original_groups.copy()
    before = out / (name + "-before.json"); after = out / (name + "-after.json")
    first = old.save_result(model, before, data=data); second = save_result(model, after, data=data)
    for key in first:
        if key not in ("clusters", "evidence"):
            assert first[key] == second[key], (name, key)
    assert model.cov_kwds["groups"] is original_groups
    if isinstance(original_groups, pd.DataFrame):
        pd.testing.assert_frame_equal(original_groups, groups_before)
    elif isinstance(original_groups, pd.Series):
        pd.testing.assert_series_equal(original_groups, groups_before)
    else:
        np.testing.assert_array_equal(original_groups, groups_before)
    csv_before = before.with_suffix(".csv").read_bytes(); csv_after = after.with_suffix(".csv").read_bytes()
    assert csv_before == csv_after
    reports.append({"case": name, "before": first["clusters"], "after": second["clusters"],
                    "inference_df": second["inference"]["df"], "math_fields_equal": True,
                    "original_groups_unchanged": True, "csv_bytes_equal": True,
                    "csv_sha256": hashlib.sha256(csv_after).hexdigest()})
(root / "sm-groups-comparison.json").write_text(json.dumps(reports, ensure_ascii=False, indent=2) + "\n")
print(json.dumps(reports, ensure_ascii=False, indent=2))
