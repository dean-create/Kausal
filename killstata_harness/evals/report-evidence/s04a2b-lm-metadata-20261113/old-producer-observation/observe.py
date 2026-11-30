"""Locked linearmodels metadata observations; public synthetic objects only."""
from pathlib import Path
import hashlib
import json
from importlib import metadata

import numpy as np
import pandas as pd
from linearmodels.panel import PanelOLS
from linearmodels.iv import IV2SLS

from killstata_econometrics_engine.research import load_result, save_result
from killstata_econometrics_engine.result_schema import read_result_document

ROOT = Path("/Users/cw/Desktop/KillStata-main/killstata_harness")
OUT = Path(__file__).parent
sha = lambda raw: hashlib.sha256(raw).hexdigest()
source_paths = [ROOT / "engine/src/killstata_econometrics_engine/save_result.py",
                ROOT / "engine/src/killstata_econometrics_engine/result_schema.py",
                ROOT / "engine/tests/test_save_result.py"]
site = Path("/Users/cw/.killstata-harness/runtime/venv/lib/python3.12/site-packages/linearmodels")
source_paths += [site / f for f in ("panel/results.py", "panel/model.py", "panel/covariance.py",
                                   "panel/data.py", "iv/results.py", "iv/covariance.py")]
before = {str(p): sha(p.read_bytes()) for p in source_paths}
rng = np.random.default_rng(20261113)
d = pd.DataFrame({"unit_id": np.repeat(np.arange(8), 6), "year": np.tile(np.arange(6), 8)})
d["x"] = rng.normal(size=len(d)); d["z"] = d.x + rng.normal(size=len(d))
d["c"] = rng.normal(size=len(d)); d["y"] = .4 * d.x + .2 * d.c + rng.normal(size=len(d))
d["industry"] = (d.unit_id + d.year) % 3
panel = d.set_index(["unit_id", "year"])
reports = []
fixtures = []

def observe(name, result, data, fixture=False):
    cov_obj = getattr(getattr(result, "_deferred_cov", None), "__self__", None)
    config = getattr(result, "cov_config", None)
    groups = (config or {}).get("clusters") if config is not None else getattr(cov_obj, "_clusters", None)
    a = np.asarray(groups) if groups is not None else None
    dimensions = [] if a is None else [a] if a.ndim == 1 else [a[:, i] for i in range(a.shape[1])]
    counts = [int(pd.Series(v).nunique()) for v in dimensions]
    other = getattr(result.model, "_other_effect_cats", None)
    reports.append({"case": name, "nobs": result.nobs, "class": type(result).__name__,
                    "included_effects": getattr(result, "included_effects", []),
                    "index_names": list(getattr(result.model.dependent, "index", pd.Index([])).names),
                    "model_effects": {k: getattr(result.model, k, None) for k in ("entity_effects", "time_effects", "other_effects")},
                    "other_effect_columns": list(other.dataframe.columns) if other is not None else [],
                    "other_effect_variables": list(other.vars) if other is not None else [],
                    "cov_class": type(cov_obj).__name__ if cov_obj is not None else None,
                    "cov_config_keys": list(config) if config is not None else None,
                    "cluster_type": type(groups).__name__, "cluster_shape": list(a.shape) if a is not None else None,
                    "cluster_original_columns": list(groups.columns) if isinstance(groups, pd.DataFrame) else None,
                    "counts_by_dimension": counts,
                    "debiased": getattr(result, "_debiased", None),
                    "panel_cov_state": {k: getattr(cov_obj, k, None) for k in ("_scale", "_extra_df", "_group_debias")}})
    if fixture:
        prefix = OUT / "legacy-v1" / name
        record = save_result(result, prefix.with_suffix(".json"), data=data)
        raw = prefix.with_suffix(".json").read_bytes()
        csv = prefix.with_suffix(".csv").read_bytes()
        env = read_result_document(prefix.with_suffix(".json"))
        assert env.legacy is True and env.provenance_verified is False
        assert env.data == record == load_result(prefix.with_suffix(".json"))
        assert prefix.with_suffix(".json").read_bytes() == raw
        assert prefix.with_suffix(".csv").read_bytes() == csv
        np.testing.assert_array_equal(np.asarray(record["coefficients"]["estimate"]), result.params.to_numpy())
        np.testing.assert_array_equal(np.asarray(record["vcov"]["matrix"]), result.cov.to_numpy())
        fixtures.append({"case": name, "producer_sha256": before[str(source_paths[0])],
                         "json_sha256": sha(raw), "csv_sha256": sha(csv), "legacy": env.legacy,
                         "provenance_verified": env.provenance_verified,
                         "fixed_effects": record["fixed_effects"], "clusters": record["clusters"]})

r = PanelOLS(panel.y, panel[["x", "c"]], entity_effects=True, time_effects=True).fit(
    cov_type="clustered", cluster_entity=True, cluster_time=True)
observe("panel_named_twoway", r, panel, fixture=True)
r = PanelOLS(panel.y, panel[["x", "c"]], entity_effects=True,
             other_effects=panel[["industry"]]).fit(cov_type="robust")
observe("panel_named_other_effect", r, panel)
anonymous = panel.rename_axis(index=[None, None])
r = PanelOLS(anonymous.y, anonymous[["x", "c"]], entity_effects=True, time_effects=True).fit(
    cov_type="clustered", clusters=anonymous[["industry"]])
observe("panel_unnamed_index", r, anonymous)
for label, clusters in (("iv_oneway", d.unit_id), ("iv_twoway", d[["unit_id", "year"]])):
    r = IV2SLS.from_formula("y ~ 1 + c + [x ~ z]", d).fit(cov_type="clustered", clusters=clusters)
    observe(label, r, d, fixture=label == "iv_twoway")

after = {str(p): sha(p.read_bytes()) for p in source_paths}
assert before == after
assert reports[0]["counts_by_dimension"] == [8, 6]
assert reports[1]["other_effect_columns"] == ["industry"]
assert reports[2]["index_names"] == ["entity", "time"]
assert reports[3]["counts_by_dimension"] == [8]
assert reports[4]["counts_by_dimension"] == [8, 6]
payload = {"version": metadata.version("linearmodels"), "seed": 20261113,
           "reports": reports, "legacy_fixtures": fixtures, "source_before": before,
           "source_after": after, "source_drift": [], "provider_requests": 0}
(OUT / "observations.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
print(json.dumps({"reports": reports, "legacy_fixtures": fixtures, "source_drift": []}, ensure_ascii=False, indent=2))
