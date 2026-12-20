"""Unit & CLI tests for killstata_econometrics_engine.panel_key_check."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from killstata_econometrics_engine.errors import EngineError
from killstata_econometrics_engine.panel_key_check import (
    check_panel_key,
    check_panel_key_dir,
)

ENGINE_SRC = Path(__file__).resolve().parents[1] / "src"


def _run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{ENGINE_SRC}{os.pathsep}{existing}" if existing else str(ENGINE_SRC)
    return subprocess.run(
        [sys.executable, "-P", "-m", "killstata_econometrics_engine.panel_key_check", *args],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_duplicate_panel_keys_counts_and_top3_examples(tmp_path: Path) -> None:
    csv_path = tmp_path / "panel_dup.csv"
    rows = [
        "firm_id,year,y",
        # F002/2020 x 4
        "F002,2020,1.0",
        "F002,2020,2.0",
        "F002,2020,3.0",
        "F002,2020,4.0",
        # F001/2020 x 3
        "F001,2020,1.5",
        "F001,2020,2.5",
        "F001,2020,3.5",
        # F001/2019 x 2
        "F001,2019,0.5",
        "F001,2019,0.8",
        # F003/2021 x 2 (4th group — should be excluded from top 3 by tie-break on entity string)
        "F003,2021,5.0",
        "F003,2021,5.1",
        # Unique rows
        "F004,2020,9.0",
        "F004,2021,9.2",
    ]
    csv_path.write_text("\n".join(rows) + "\n", encoding="utf-8")
    before_hash = _sha256(csv_path)

    proc = _run_cli("--input", str(csv_path), "--entity-col", "firm_id", "--time-col", "year")
    assert proc.returncode == 0, proc.stderr
    payload = json.loads(proc.stdout)
    assert payload == {
        "checked": True,
        "inputName": "panel_dup.csv",
        "keyColumns": ["firm_id", "year"],
        "totalRows": 13,
        "duplicateRows": 11,
        "duplicateGroups": 4,
        "nullKeyRows": 0,
        "examples": [
            {"entity": "F002", "time": "2020", "count": 4},
            {"entity": "F001", "time": "2020", "count": 3},
            {"entity": "F001", "time": "2019", "count": 2},
        ],
    }
    assert _sha256(csv_path) == before_hash


def test_unique_panel_zero_duplicates(tmp_path: Path) -> None:
    csv_path = tmp_path / "clean_panel.csv"
    csv_path.write_text(
        "企业代码,年份,roe\n000001,2020,0.12\n000001,2021,0.14\n000002,2020,0.09\n000002,2021,0.11\n",
        encoding="utf-8",
    )
    res = check_panel_key(csv_path, "企业代码", "年份")
    assert res["checked"] is True
    assert res["inputName"] == "clean_panel.csv"
    assert res["keyColumns"] == ["企业代码", "年份"]
    assert res["totalRows"] == 4
    assert res["duplicateRows"] == 0
    assert res["duplicateGroups"] == 0
    assert res["nullKeyRows"] == 0
    assert res["examples"] == []


def test_null_keys_separated_from_duplicate_keys(tmp_path: Path) -> None:
    # Repeated null keys must NEVER inflate duplicateRows
    csv_only_nulls = tmp_path / "null_keys.csv"
    csv_only_nulls.write_text(
        "firm_id,year,y\n"
        ",2020,1\n"
        ",2020,2\n"
        "F001,,3\n"
        "F001,,4\n"
        "F001,2020,5\n"
        "F002,2020,6\n",
        encoding="utf-8",
    )
    res_null_only = check_panel_key(csv_only_nulls, "firm_id", "year")
    assert res_null_only["checked"] is True
    assert res_null_only["totalRows"] == 6
    assert res_null_only["nullKeyRows"] == 4
    assert res_null_only["duplicateRows"] == 0
    assert res_null_only["duplicateGroups"] == 0
    assert res_null_only["examples"] == []

    # Mixed null keys + genuine non-null duplicates
    csv_mixed = tmp_path / "mixed_null_and_dup.csv"
    csv_mixed.write_text(
        "firm_id,year,y\n"
        ",2020,1\n"
        ",2020,2\n"
        "F001,2020,3\n"
        "F001,2020,4\n"
        "F002,2020,5\n",
        encoding="utf-8",
    )
    res_mixed = check_panel_key(csv_mixed, "firm_id", "year")
    assert res_mixed["totalRows"] == 5
    assert res_mixed["nullKeyRows"] == 2
    assert res_mixed["duplicateRows"] == 2
    assert res_mixed["duplicateGroups"] == 1
    assert res_mixed["examples"] == [{"entity": "F001", "time": "2020", "count": 2}]


def test_example_string_clipping_and_control_char_stripping(tmp_path: Path) -> None:
    csv_path = tmp_path / "ctrl_long.csv"
    long_id = "FIRM_\t_CTRL_" + ("X" * 60)
    csv_path.write_text(
        f'firm_id,year,y\n"{long_id}",2020,1\n"{long_id}",2020,2\n',
        encoding="utf-8",
    )
    res = check_panel_key(csv_path, "firm_id", "year")
    assert res["duplicateRows"] == 2
    entity_out = res["examples"][0]["entity"]
    assert "\t" not in entity_out
    assert len(entity_out) == 48
    assert entity_out.startswith("FIRM__CTRL_X")


def test_inputs_dir_single_match_no_match_and_ambiguous(tmp_path: Path) -> None:
    # 1. Single match among multiple tables
    dir_single = tmp_path / "single"
    dir_single.mkdir()
    (dir_single / "meta.csv").write_text("country,gdp\nCN,100\nUS,200\n", encoding="utf-8")
    (dir_single / "panel.csv").write_text(
        "firm_id,year,y\nF1,2020,1\nF1,2020,2\nF2,2020,3\n",
        encoding="utf-8",
    )
    proc_single = _run_cli("--inputs-dir", str(dir_single), "--entity-col", "firm_id", "--time-col", "year")
    assert proc_single.returncode == 0
    data_single = json.loads(proc_single.stdout)
    assert data_single["checked"] is True
    assert data_single["inputName"] == "panel.csv"
    assert data_single["duplicateRows"] == 2
    assert data_single["duplicateGroups"] == 1

    # 2. No matching table
    dir_none = tmp_path / "none"
    dir_none.mkdir()
    (dir_none / "other.csv").write_text("a,b\n1,2\n", encoding="utf-8")
    proc_none = _run_cli("--inputs-dir", str(dir_none), "--entity-col", "firm_id", "--time-col", "year")
    assert proc_none.returncode == 0
    assert json.loads(proc_none.stdout) == {"checked": False, "reason": "no_matching_table"}

    # 3. Ambiguous (>= 2 matching tables)
    dir_amb = tmp_path / "ambiguous"
    dir_amb.mkdir()
    (dir_amb / "p1.csv").write_text("firm_id,year,y\nF1,2020,1\n", encoding="utf-8")
    (dir_amb / "p2.csv").write_text("firm_id,year,z\nF1,2020,2\n", encoding="utf-8")
    proc_amb = _run_cli("--inputs-dir", str(dir_amb), "--entity-col", "firm_id", "--time-col", "year")
    assert proc_amb.returncode == 0
    assert json.loads(proc_amb.stdout) == {"checked": False, "reason": "ambiguous_tables"}


def test_symlink_rejection(tmp_path: Path) -> None:
    real_csv = tmp_path / "real.csv"
    real_csv.write_text("firm_id,year,y\nF1,2020,1\nF1,2020,2\n", encoding="utf-8")
    link_csv = tmp_path / "link.csv"
    link_csv.symlink_to(real_csv)

    # Direct Python API rejects symlink input
    with pytest.raises(EngineError) as exc_info:
        check_panel_key(link_csv, "firm_id", "year")
    assert exc_info.value.code == "SYMLINK_REJECTED"

    # CLI rejects symlink --input with non-zero exit code
    proc = _run_cli("--input", str(link_csv), "--entity-col", "firm_id", "--time-col", "year")
    assert proc.returncode != 0
    payload = json.loads(proc.stdout)
    assert payload["checked"] is False
    assert payload["reason"] == "symlink_rejected"

    # --inputs-dir ignores symlink files (never follows them)
    inputs_dir = tmp_path / "inputs"
    inputs_dir.mkdir()
    (inputs_dir / "linked_panel.csv").symlink_to(real_csv)
    dir_res = check_panel_key_dir(inputs_dir, "firm_id", "year")
    assert dir_res == {"checked": False, "reason": "no_matching_table"}

    # Symlink directory itself is rejected
    link_dir = tmp_path / "inputs_link"
    link_dir.symlink_to(inputs_dir, target_is_directory=True)
    with pytest.raises(EngineError) as dir_exc:
        check_panel_key_dir(link_dir, "firm_id", "year")
    assert dir_exc.value.code == "SYMLINK_REJECTED"


def test_excel_respects_read_json_confirmation(tmp_path: Path) -> None:
    import openpyxl

    from killstata_econometrics_engine.tables import profile_workbook

    inputs = tmp_path / "inputs"
    inputs.mkdir()
    meta = inputs / ".ks-meta"
    meta.mkdir()

    xlsx_path = inputs / "firms.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "企业表"
    ws.append(["说明：上市公司代码", None, None])
    ws.append(["firm_id", "year", "y"])
    ws.append(["000001", 2020, 1.0])
    ws.append(["000001", 2020, 2.0])
    ws.append(["000002", 2020, 3.0])
    wb.save(xlsx_path)

    # Unconfirmed Excel returns checked: false cleanly without bypassing read confirmation
    proc_unconf = _run_cli("--input", str(xlsx_path), "--entity-col", "firm_id", "--time-col", "year")
    assert proc_unconf.returncode == 0
    assert json.loads(proc_unconf.stdout)["checked"] is False
    assert json.loads(proc_unconf.stdout)["reason"] == "unconfirmed_read_spec"

    # Confirmed via .read.json preserves leading-zero firm_id and detects duplicate
    prof = profile_workbook(xlsx_path)
    (meta / "firms.xlsx.read.json").write_text(
        json.dumps({
            "sha256": prof["sha256"],
            "sheet": "企业表",
            "headerRows": 2,
            "nameRow": 2,
            "namesMode": "row",
            "footerRows": 0,
            "textColumns": ["firm_id"],
            "textColumnIndexes": [0],
            "confirmedBy": "user",
        }),
        encoding="utf-8",
    )
    proc_conf = _run_cli("--input", str(xlsx_path), "--entity-col", "firm_id", "--time-col", "year")
    assert proc_conf.returncode == 0, proc_conf.stderr
    payload = json.loads(proc_conf.stdout)
    assert payload == {
        "checked": True,
        "inputName": "firms.xlsx",
        "keyColumns": ["firm_id", "year"],
        "totalRows": 3,
        "duplicateRows": 2,
        "duplicateGroups": 1,
        "nullKeyRows": 0,
        "examples": [{"entity": "000001", "time": "2020", "count": 2}],
    }


def test_lazy_imports_no_heavy_modules_on_import() -> None:
    env = dict(os.environ)
    existing = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{ENGINE_SRC}{os.pathsep}{existing}" if existing else str(ENGINE_SRC)
    code = (
        "import sys, killstata_econometrics_engine.panel_key_check; "
        "heavy = [m for m in ('pandas', 'numpy', 'scipy', 'duckdb', 'statspai') if m in sys.modules]; "
        "assert not heavy, f'Unexpected heavy imports: {heavy}'"
    )
    proc = subprocess.run([sys.executable, "-P", "-c", code], capture_output=True, text=True, env=env, check=False)
    assert proc.returncode == 0, proc.stderr
