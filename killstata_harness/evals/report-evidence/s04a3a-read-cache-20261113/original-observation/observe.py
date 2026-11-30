"""只观察公开小表、attrs与实际拟合对象，不实现候选或运行Provider。"""
from pathlib import Path
import hashlib
import json
import os

import numpy as np
import pandas as pd
from openpyxl import Workbook
import pyfixest as pf
from linearmodels.panel import PanelOLS
import statsmodels.formula.api as smf

from killstata_econometrics_engine.tables import read_table
from killstata_econometrics_engine.research_identity import create_row_identity, match_rows_one_to_one

ROOT = Path("/Users/cw/Desktop/KillStata-main/killstata_harness")
OUT = Path(__file__).parent
source_files = ["engine/src/killstata_econometrics_engine/" + n + ".py" for n in
                ("tables", "research_identity", "save_result", "result_schema")]
source_files += ["apps/gateway/src/inputs-read.ts", "apps/gateway/src/repro.ts"]
sha = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
before = {n: sha(ROOT / n) for n in source_files}

def frame_view(frame):
    return {"rows": len(frame), "types": frame.dtypes.astype(str).to_dict(),
            "values": [[None if pd.isna(v) else v.item() if isinstance(v, np.generic) else v
                        for v in row] for row in frame.itertuples(index=False, name=None)],
            "fromCache": frame.attrs["read_receipt"]["fromCache"],
            "receipt_column_types": {k: v["type"] for k, v in frame.attrs["read_receipt"]["columns"].items()}}

os.chdir(OUT / "tables")
wb = Workbook(); ws = wb.active; ws.title = "Data"
ws.append(["code", "value"]); ws.append([1, 10]); ws.append([2, 20])
source = Path("small.xlsx"); wb.save(source)
meta = Path(".ks-meta"); meta.mkdir(exist_ok=True)
spec = {"sheet": "Data", "headerRows": 1, "nameRow": 1, "namesMode": "row", "footerRows": 0,
        "textColumns": [], "textColumnIndexes": [], "sha256": sha(source)}
(meta / "small.xlsx.read.json").write_text(json.dumps(spec))
first = read_table(source, cache=True, verbose=False)
spec["textColumnIndexes"] = [0]
(meta / "small.xlsx.read.json").write_text(json.dumps(spec))
cached = read_table(source, cache=True, verbose=False)
fresh = read_table(source, cache=False, verbose=False)
assert cached.attrs["read_receipt"]["fromCache"] is True
assert str(cached.code.dtype) != str(fresh.code.dtype)
cache_case = {"first": frame_view(first), "afterChangedSpecCached": frame_view(cached),
              "afterChangedSpecFresh": frame_view(fresh), "source_sha256": sha(source),
              "actualSpecChangedOnly": "textColumnIndexes [] -> [0]"}

Path("markers.csv").write_text("x\nNA\n—\n1\n")
listed = read_table("markers.csv", na_markers=["NA", "—"], cache=False, verbose=False)
generated = read_table("markers.csv", na_markers=(v for v in ["NA", "—"]), cache=False, verbose=False)
assert listed.x.isna().sum() == 2 and generated.x.isna().sum() == 0
generator_case = {"list": frame_view(listed), "generator": frame_view(generated)}

base = pd.DataFrame({"key": [1, 2, 3], "value": [4, 5, 6]})
base.attrs["read_receipt"] = {"source": "synthetic-A", "sha256": "a" * 64, "rows": 3}
base = create_row_identity(base, "caller-source-A", "Data", column="left_id")
other = create_row_identity(pd.DataFrame({"key": [1, 2, 3], "value": [7, 8, 9]}),
                            "caller-source-B", "Data", column="right_id")
other.attrs["read_receipt"] = {"source": "synthetic-B", "sha256": "b" * 64, "rows": 3}
operations = {"filter": base.iloc[[2, 0]], "filter_reset": base.iloc[[2, 0]].reset_index(drop=True),
              "change_values": base.assign(value=[400, 500, 600]),
              "concat_same": pd.concat([base, base]), "merge_same_attrs": base.merge(base, on="key"),
              "merge_different_attrs": base.merge(other, on="key"),
              "strict_match": match_rows_one_to_one(base, other, key_columns=["key"],
                  left_identity_columns=["left_id"], right_identity_columns=["right_id"])}
attrs_case = {k: {"rows": len(f), "columns": list(f.columns), "attrs": f.attrs,
                  "identity_columns": {c: list(f[c]) for c in f.columns if c.endswith("_id")}}
              for k, f in operations.items()}

os.chdir(OUT / "models")
rng = np.random.default_rng(20261113)
d = pd.DataFrame({"unit": np.repeat(range(8), 6), "year": np.tile(range(6), 8)})
d["x"] = rng.normal(size=48); d["y"] = 2.5 * d.x + rng.normal(size=48)
d = create_row_identity(d, "caller-synthetic-source", "Data", column="row_id")
d.index = ["input-" + str(i) for i in range(48)]
d.loc["input-3", "y"] = np.nan
p = pf.feols("y ~ x | unit + year", d, vcov={"CRV1": "unit"})
panel = d.set_index(["unit", "year"])
l = PanelOLS(panel.y, panel[["x"]], entity_effects=True, time_effects=True).fit(cov_type="robust")
s = smf.ols("y ~ x", d).fit()
model_cases = {
 "pyfixest": {"nobs": int(p._N), "physical_rows": p._N_rows,
               "data_index_head": list(p._data.index[:5]), "row_id_column_retained": "row_id" in p._data,
               "row_id_positions": [int(v.rsplit(":", 1)[1]) for v in p._data.row_id],
               "na_index_type": type(p._na_index).__name__,
               "na_index": [int(v) for v in sorted(p._na_index)]},
 "linearmodels": {"nobs": l.nobs, "dependent_columns": list(l.model.dependent.dataframe.columns),
                  "exog_columns": list(l.model.exog.dataframe.columns),
                  "used_index_head": [list(v) for v in l.resids.index[:5]],
                  "used_index_unique": l.resids.index.is_unique},
 "statsmodels": {"nobs": s.nobs, "original_frame_rows": len(s.model.data.frame),
                 "original_frame_row_id_retained": "row_id" in s.model.data.frame,
                 "row_labels_head": list(s.model.data.row_labels[:5]),
                 "missing_row_idx": list(s.model.data.missing_row_idx),
                 "orig_exog_rows": len(s.model.data.orig_exog)},
}
assert 3 not in model_cases["pyfixest"]["row_id_positions"]
assert "input-3" not in s.model.data.row_labels
assert before == {n: sha(ROOT / n) for n in source_files}
payload = {"cache_spec_case": cache_case, "generator_na_case": generator_case,
           "attrs": attrs_case, "model_rows": model_cases, "source_before": before,
           "source_after": {n: sha(ROOT / n) for n in source_files}, "source_drift": [],
           "versions": {"pandas": pd.__version__}, "provider_requests": 0}
(OUT / "observations.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
print(json.dumps({"cache_spec_case": cache_case, "generator_na_case": generator_case,
                  "attrs_summary": {k: {"rows": v["rows"], "attrs": v["attrs"]} for k, v in attrs_case.items()},
                  "model_rows": model_cases, "source_drift": []}, ensure_ascii=False, indent=2))
