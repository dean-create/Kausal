"""公开小CSV的确定性窗口复现与已有快照正控，不实现候选。"""
from pathlib import Path
import hashlib
import json
import os
from unittest.mock import patch

from openpyxl import Workbook
from killstata_econometrics_engine import protocol
from killstata_econometrics_engine import tables

ROOT = Path("/Users/cw/Desktop/KillStata-main/killstata_harness")
OUT = Path(__file__).parent
paths = ["engine/src/killstata_econometrics_engine/" + name + ".py" for name in
         ("tables", "protocol", "research_identity", "save_result")]
sha = lambda raw: hashlib.sha256(raw).hexdigest()
before = {name: sha((ROOT / name).read_bytes()) for name in paths}
original, changed = b"x\n1\n", b"x\n99\n"

os.chdir(OUT / "after-load")
source = Path("source.csv").resolve(); source.write_bytes(original)
real_load = tables._load
def after_parse(path, *args, **kw):
    parsed = real_load(path, *args, **kw)
    source.write_bytes(changed)
    return parsed
with patch.object(tables, "_load", side_effect=after_parse):
    result = tables.read_table(source, cache=False, verbose=False)
assert result.x.tolist() == [1]
assert result.attrs["read_receipt"]["sha256"] == sha(changed)
after_case = {"parsed_values": result.x.tolist(), "parsed_source_sha256": sha(original),
              "receipt_sha256": result.attrs["read_receipt"]["sha256"],
              "current_source_sha256": sha(source.read_bytes()), "same_version": False}

os.chdir(OUT / "cache-window")
source = Path("source.csv").resolve(); source.write_bytes(original)
def before_parse(path, *args, **kw):
    source.write_bytes(changed)
    return real_load(path, *args, **kw)
with patch.object(tables, "_load", side_effect=before_parse):
    first = tables.read_table(source, cache=True, verbose=False)
source.write_bytes(original)
second = tables.read_table(source, cache=True, verbose=False)
assert first.x.tolist() == second.x.tolist() == [99]
assert second.attrs["read_receipt"]["fromCache"] is True
assert second.attrs["read_receipt"]["sha256"] != sha(source.read_bytes())
cache_case = {"parsed_then_cached": first.x.tolist(), "restored_current_values": [1],
              "hot_values": second.x.tolist(), "hot_receipt_sha256": second.attrs["read_receipt"]["sha256"],
              "actual_source_sha256": sha(source.read_bytes()), "fromCache": True}

os.chdir(OUT / "reuse-snapshot")
source = Path("source.csv").resolve(); source.write_bytes(original)
with protocol._execution_snapshot(str(source)) as snapshot:
    snapshot = Path(snapshot); source.write_bytes(changed)
    fixed = tables.read_table(snapshot, cache=False, verbose=False)
    assert snapshot.read_bytes() == original
    assert fixed.x.tolist() == [1]
    assert fixed.attrs["read_receipt"]["sha256"] == sha(original)
    stable_case = {"values": fixed.x.tolist(), "receipt_sha256": fixed.attrs["read_receipt"]["sha256"],
                   "captured_sha256": sha(original), "original_now_sha256": sha(source.read_bytes()),
                   "snapshot_basename": snapshot.name, "temporary_path_disclosed": False}

os.chdir(OUT / "coordinates")
csv = Path("multiline.csv")
csv.write_text('id,text\n1,"a\nb"\n\n2,c\n3,d\nnote,footer\n')
fmt, sheets, extra = tables._load(csv)
rows = sheets[0].rows
positions = [i for i, row in enumerate(rows[1:-1], start=2) if any(kind != "empty" for _, kind in row)]
df = tables.read_table(csv, footer_rows=1, cache=False, verbose=False)
assert positions == [2, 4, 5] and len(df) == 3
wb = Workbook(); ws = wb.active; ws.title = "Data"
ws.append(["id", "value"]); ws.append([1, 10]); ws.append([]); ws.append([2, 20]); ws.append(["note", "footer"])
xlsx = Path("blank.xlsx"); wb.save(xlsx)
_, sheets, _ = tables._load(xlsx, sheet="Data")
excel_positions = [i for i, row in enumerate(sheets[0].rows[1:-1], start=2) if any(kind != "empty" for _, kind in row)]
x = tables.read_table(xlsx, sheet="Data", header_rows=1, footer_rows=1, cache=False, verbose=False)
assert excel_positions == [2, 4] and len(x) == 2
coordinates = {"csv_logical_records": len(rows), "csv_text_lines": len(csv.read_text().splitlines()),
               "csv_kept_1based_record_positions": positions, "csv_rows": len(df),
               "excel_kept_1based_sheet_rows": excel_positions, "excel_rows": len(x),
               "original_frame_indexes": {"csv": list(df.index), "excel": list(x.index)}}
after = {name: sha((ROOT / name).read_bytes()) for name in paths}
assert before == after
payload = {"after_parse_replacement": after_case, "cache_key_parse_window": cache_case,
           "existing_snapshot_positive": stable_case, "coordinates": coordinates,
           "source_before": before, "source_after": after, "source_drift": [], "provider_requests": 0}
(OUT / "observations.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
print(json.dumps(payload, ensure_ascii=False, indent=2))
