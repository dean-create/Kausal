"""旧/新producer同一公开拟合对象的核心字段与CSV字节比较。"""
from pathlib import Path
import hashlib
import importlib.util
import json
import sys

import pyfixest as pf
from linearmodels.panel import PanelOLS
import statsmodels.formula.api as smf
sys.path.insert(0, str(Path(__file__).parent / "tests"))
from test_save_result import panel
from killstata_econometrics_engine.research import save_result

root = Path(__file__).parent
spec = importlib.util.spec_from_file_location("killstata_econometrics_engine._baseline_result", root / "before/save_result.py")
old = importlib.util.module_from_spec(spec); spec.loader.exec_module(old)
data = panel(n=8, missing=False); indexed = data.set_index(["entity", "year"])
cases = [
    ("pyfixest", pf.feols("y ~ x | entity + year", data, vcov={"CRV1": "entity"}), data),
    ("linearmodels", PanelOLS(indexed.y, indexed[["x"]], entity_effects=True, time_effects=True).fit(cov_type="clustered", cluster_entity=True), indexed),
    ("statsmodels", smf.ols("y ~ x", data).fit(cov_type="HC1"), data),
]
out = root / "old-new-comparison"; out.mkdir()
reports = []
for library, model, d in cases:
    before = out / (library + "-v1.json"); after = out / (library + "-v2.json")
    original = old.save_result(model, before, data=d); current = save_result(model, after, data=d)
    assert original["schema_version"] == 1 and current["schema_version"] == 2
    for key, value in original.items():
        if key != "schema_version":
            assert current[key] == value, (library, key)
    csv_before = before.with_suffix(".csv").read_bytes(); csv_after = after.with_suffix(".csv").read_bytes()
    assert csv_before == csv_after
    reports.append({"library": library, "core_fields_equal": True, "csv_bytes_equal": True,
                    "csv_sha256": hashlib.sha256(csv_after).hexdigest(),
                    "old_json_sha256": hashlib.sha256(before.read_bytes()).hexdigest(),
                    "new_json_sha256": hashlib.sha256(after.read_bytes()).hexdigest()})
(root / "old-new-comparison.json").write_text(json.dumps(reports, indent=2) + "\n")
print(json.dumps(reports, indent=2))
