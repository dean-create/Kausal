from __future__ import annotations

import codecs
import json
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
import pytest

from killstata_econometrics_engine.errors import EngineError


# ---------------------------------------------------------------------------
# A1: UTF-16LE / UTF-16BE BOM Auto-Detection
# ---------------------------------------------------------------------------


def test_a1_utf16le_bom_csv_and_tsv_decode_and_read(tmp_path: Path) -> None:
    from killstata_econometrics_engine.duckdb_layer import _detect_csv_encoding, preview_table_duckdb
    from killstata_econometrics_engine.tables import _decode, preview_table, read_table

    content = "股票代码,年份,收益率\r\n000001,2021,0.12\r\n000002,2022,0.34\r\n"
    raw_le = codecs.BOM_UTF16_LE + content.encode("utf-16-le")

    text, enc = _decode(raw_le)
    assert enc == "utf-16"
    assert "\x00" not in text
    assert not text.startswith("\ufeff")
    assert text.startswith("股票代码,年份,收益率")

    csv_path = tmp_path / "excel_unicode_le.csv"
    csv_path.write_bytes(raw_le)

    df = read_table(csv_path, cache=False, verbose=False)
    assert list(df.columns) == ["股票代码", "年份", "收益率"]
    assert list(df["股票代码"]) == ["000001", "000002"]
    assert df.attrs["read_receipt"]["encoding"] == "utf-16"

    prev = preview_table(csv_path)
    assert prev["columns"] == ["股票代码", "年份", "收益率"]
    assert prev["rows"][0]["股票代码"] == "000001"

    assert _detect_csv_encoding(csv_path) == "utf-16"
    duck_prev = preview_table_duckdb(
        csv_path,
        display_name=csv_path.name,
        source_sha256="a1-test-sha-le",
        fmt="csv",
    )
    assert duck_prev["columns"] == ["股票代码", "年份", "收益率"]
    assert duck_prev["totalRows"] == 2

    tsv_content = "股票代码\t年份\t收益率\r\n000001\t2021\t0.12\r\n"
    tsv_path = tmp_path / "excel_unicode_le.tsv"
    tsv_path.write_bytes(codecs.BOM_UTF16_LE + tsv_content.encode("utf-16-le"))
    df_tsv = read_table(tsv_path, cache=False, verbose=False)
    assert list(df_tsv.columns) == ["股票代码", "年份", "收益率"]
    assert list(df_tsv["股票代码"]) == ["000001"]


def test_a1_utf16be_bom_csv_decode_and_read(tmp_path: Path) -> None:
    from killstata_econometrics_engine.duckdb_layer import _detect_csv_encoding
    from killstata_econometrics_engine.tables import _decode, read_table

    content = "企业代码,收入\n000007,100.5\n000008,200.5\n"
    raw_be = codecs.BOM_UTF16_BE + content.encode("utf-16-be")

    text, enc = _decode(raw_be)
    assert enc == "utf-16"
    assert "\x00" not in text
    assert not text.startswith("\ufeff")

    csv_path = tmp_path / "excel_unicode_be.csv"
    csv_path.write_bytes(raw_be)

    df = read_table(csv_path, cache=False, verbose=False)
    assert list(df.columns) == ["企业代码", "收入"]
    assert list(df["企业代码"]) == ["000007", "000008"]
    assert _detect_csv_encoding(csv_path) == "utf-16"


# ---------------------------------------------------------------------------
# A2: Streaming CSV/TSV _read_delimited (Zero OOM on Large Previews)
# ---------------------------------------------------------------------------


def test_a2_read_delimited_streams_without_read_bytes_when_max_rows_set(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from killstata_econometrics_engine.tables import _read_delimited

    # Create a > 80 KiB CSV with CJK characters so 64 KiB boundary splits mid-file
    lines = ["代码,名称,数值"]
    for i in range(2500):
        lines.append(f"{i:06d},中文企业名称测试_{i},{i * 1.5}")
    csv_path = tmp_path / "big_utf8.csv"
    csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    assert csv_path.stat().st_size > 70_000

    def _forbid_read_bytes(self: Path) -> bytes:
        raise AssertionError("read_bytes() must not be called when max_rows is set")

    monkeypatch.setattr(Path, "read_bytes", _forbid_read_bytes)

    sheets, extra = _read_delimited(csv_path, "csv", max_rows=15)
    assert extra["encoding"] == "utf-8-sig"
    assert extra["delimiter"] == ","
    assert len(sheets) == 1
    assert sheets[0].truncated is True
    assert len(sheets[0].rows) == 15
    assert sheets[0].rows[0][0][0] == "代码"
    assert sheets[0].rows[1][0][0] == "000000"

    # Small file with max_rows larger than row count -> truncated=False
    small_csv = tmp_path / "small.csv"
    small_csv.write_text("a,b\n1,2\n3,4\n", encoding="utf-8")
    sheets_small, _ = _read_delimited(small_csv, "csv", max_rows=10)
    assert sheets_small[0].truncated is False
    assert len(sheets_small[0].rows) == 3

    # UTF-16LE BOM streaming preview
    utf16_csv = tmp_path / "stream_utf16.csv"
    utf16_csv.write_bytes(
        codecs.BOM_UTF16_LE + "\n".join(lines[:30]).encode("utf-16-le")
    )
    sheets_u16, extra_u16 = _read_delimited(utf16_csv, "csv", max_rows=10)
    assert extra_u16["encoding"] == "utf-16"
    assert sheets_u16[0].truncated is True
    assert len(sheets_u16[0].rows) == 10
    assert sheets_u16[0].rows[0][0][0] == "代码"


# ---------------------------------------------------------------------------
# A3: DuckDB Streaming Row-Shuffle for L2 up to 500 MB
# ---------------------------------------------------------------------------


def test_a3_duckdb_streaming_shuffle_csv_parquet_dta(tmp_path: Path) -> None:
    from killstata_econometrics_engine.credibility_checks import (
        MAX_L2_DUCKDB_BYTES,
        _permute_input_inplace,
    )

    assert MAX_L2_DUCKDB_BYTES == 500 * 1024 * 1024

    # 1. CSV with leading zeros, empty cells, embedded commas & quotes
    csv_path = tmp_path / "panel.csv"
    orig_rows = [
        ("000001", "10.5", "a,b"),
        ("000002", "", 'hi"there'),
        ("000003", "30.0", "plain"),
        ("000004", "40.25", "中文,注释"),
        ("000005", "50.0", ""),
        ("000006", "60.0", "z"),
    ]
    csv_lines = ["code,val,note"]
    for c, v, n in orig_rows:
        escaped = '"' + n.replace('"', '""') + '"' if ("," in n or '"' in n) else n
        csv_lines.append(f"{c},{v},{escaped}")
    csv_path.write_text("\n".join(csv_lines) + "\n", encoding="utf-8")

    _permute_input_inplace(csv_path, seed=20261201, force_duckdb=True)
    import csv as _csv

    with open(csv_path, "r", encoding="utf-8", newline="") as fh:
        after = list(_csv.reader(fh))
    assert after[0] == ["code", "val", "note"]
    after_tuples = [tuple(r) for r in after[1:]]
    assert sorted(after_tuples) == sorted(orig_rows)
    assert after_tuples != orig_rows

    # 2. Parquet
    pq_path = tmp_path / "panel.parquet"
    df_orig = pd.DataFrame(
        {"id": [f"{i:06d}" for i in range(1, 31)], "y": [float(i) for i in range(1, 31)]}
    )
    df_orig.to_parquet(pq_path, index=False)
    _permute_input_inplace(pq_path, seed=20261201, force_duckdb=True)
    df_pq = pd.read_parquet(pq_path)
    assert list(df_pq.columns) == ["id", "y"]
    assert sorted(df_pq["id"].tolist()) == sorted(df_orig["id"].tolist())
    assert df_pq["id"].tolist() != df_orig["id"].tolist()

    # 3. DTA (including multi-chunk schema reconciliation: chunk 1 all-null string col vs chunk 2 strings)
    dta_path = tmp_path / "panel.dta"
    df_orig.to_stata(dta_path, write_index=False, version=118)
    _permute_input_inplace(dta_path, seed=20261201, force_duckdb=True)
    df_dta = pd.read_stata(dta_path)
    assert sorted(df_dta["id"].tolist()) == sorted(df_orig["id"].tolist())
    assert df_dta["id"].tolist() != df_orig["id"].tolist()

    from killstata_econometrics_engine.credibility_checks import _permute_duckdb_dta_inplace

    dta_sparse = tmp_path / "sparse_chunks.dta"
    df_sparse = pd.DataFrame(
        {
            "id": [1, 2, 3, 4, 5, 6],
            "note": ["", "", "alpha", "beta", "gamma", "delta"],
            "y": [float("nan"), float("nan"), 1.5, 2.5, 3.5, 4.5],
        }
    )
    df_sparse.to_stata(dta_sparse, write_index=False, version=118)
    _permute_duckdb_dta_inplace(dta_sparse, seed=20261201, _chunksize=2)
    df_sparse_after = pd.read_stata(dta_sparse)
    assert sorted(df_sparse_after["id"].tolist()) == [1, 2, 3, 4, 5, 6]
    assert sorted(str(v) for v in df_sparse_after["note"].fillna("").tolist()) == sorted(
        ["", "", "alpha", "beta", "gamma", "delta"]
    )


def test_a3_assess_l2_threshold_500mb_for_tabular_and_64mb_for_excel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from killstata_econometrics_engine.credibility_checks import MAX_L2_DUCKDB_BYTES, assess_l2

    inputs_dir = tmp_path / "inputs"
    outputs_dir = tmp_path / "outputs"
    work_dir = tmp_path / "work"
    inputs_dir.mkdir()
    outputs_dir.mkdir()
    work_dir.mkdir()

    csv_file = inputs_dir / "huge.csv"
    csv_file.write_text("x,y\n1,2\n3,4\n", encoding="utf-8")
    xlsx_file = inputs_dir / "huge.xlsx"
    xlsx_file.write_bytes(b"placeholder")
    entry = outputs_dir / "run.py"
    entry.write_text("print('ok')\n", encoding="utf-8")
    main_res = outputs_dir / "main_result.json"
    main_res.write_text(
        json.dumps(
            {
                "schema": "killstata_result",
                "version": 2,
                "method": "ols",
                "library": "statsmodels",
                "nobs": 100,
                "coefficients": {
                    "names": ["x"],
                    "estimate": [1.5],
                    "std_error": [0.2],
                    "t": [7.5],
                    "p": [0.0001],
                    "ci_low": [1.1],
                    "ci_high": [1.9],
                },
            }
        ),
        encoding="utf-8",
    )

    real_stat = Path.stat

    def _fake_stat(self: Path, *args, **kwargs):
        st = real_stat(self, *args, **kwargs)
        if self == csv_file:
            return SimpleNamespace(st_size=MAX_L2_DUCKDB_BYTES + 1, st_mode=st.st_mode)
        if self == xlsx_file:
            return SimpleNamespace(st_size=65 * 1024 * 1024, st_mode=st.st_mode)
        return st

    monkeypatch.setattr(Path, "stat", _fake_stat)

    res_csv = assess_l2(
        {
            "mainResultPath": str(main_res),
            "entrypointPath": str(entry),
            "inputsDir": str(inputs_dir),
            "outputsDir": str(outputs_dir),
            "workDir": str(work_dir),
            "primaryInputPath": str(csv_file),
        }
    )
    assert res_csv["reason"] == "primary_input_exceeds_500mb"

    res_xlsx = assess_l2(
        {
            "mainResultPath": str(main_res),
            "entrypointPath": str(entry),
            "inputsDir": str(inputs_dir),
            "outputsDir": str(outputs_dir),
            "workDir": str(work_dir),
            "primaryInputPath": str(xlsx_file),
        }
    )
    assert res_xlsx["reason"] == "primary_input_exceeds_64mb"


# ---------------------------------------------------------------------------
# A6-py: Wide-Table Column Pagination in tables.py, duckdb_layer.py, readonly_worker.py
# ---------------------------------------------------------------------------


def test_a6_wide_table_column_pagination_csv_xlsx_parquet_cli_worker(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from killstata_econometrics_engine.readonly_worker import _dispatch
    from killstata_econometrics_engine.tables import main as tables_main, preview_table

    cols = [f"x_{i:02d}" for i in range(1, 66)]
    df = pd.DataFrame([{c: f"v{r}_{c}" for c in cols} for r in range(3)])

    csv_path = tmp_path / "wide.csv"
    df.to_csv(csv_path, index=False)

    pq_path = tmp_path / "wide.parquet"
    df.to_parquet(pq_path, index=False)

    xlsx_path = tmp_path / "wide.xlsx"
    df.to_excel(xlsx_path, index=False)

    for path in (csv_path, pq_path, xlsx_path):
        # Page 1: cols 0..39
        p1 = preview_table(path, offset=0, limit=2, col_offset=0, col_limit=40)
        assert p1["totalCols"] == 65
        assert p1["colOffset"] == 0
        assert p1["colLimit"] == 40
        assert p1["columns"] == cols[:40]
        assert len(p1["rows"]) == 2
        assert list(p1["rows"][0].keys()) == cols[:40]

        # Page 2: cols 40..64
        p2 = preview_table(path, offset=0, limit=2, col_offset=40, col_limit=40)
        assert p2["totalCols"] == 65
        assert p2["colOffset"] == 40
        assert p2["colLimit"] == 40
        assert p2["columns"] == cols[40:]
        assert list(p2["rows"][0].keys()) == cols[40:]

        # Default (col_limit omitted): backwards-compatible full columns
        p_all = preview_table(path, offset=0, limit=2)
        assert p_all["totalCols"] == 65
        assert p_all["colOffset"] == 0
        assert len(p_all["columns"]) == 65

    # Invalid arguments rejected
    with pytest.raises(EngineError) as exc_off:
        preview_table(csv_path, col_offset=-1)
    assert exc_off.value.code == "INVALID_ARGUMENT"

    with pytest.raises(EngineError) as exc_lim:
        preview_table(csv_path, col_limit=0)
    assert exc_lim.value.code == "INVALID_ARGUMENT"

    with pytest.raises(EngineError) as exc_bool:
        preview_table(csv_path, col_offset=True)  # type: ignore[arg-type]
    assert exc_bool.value.code == "INVALID_ARGUMENT"

    # CLI
    rc = tables_main(["preview", str(csv_path), "--col-offset", "40", "--col-limit", "20"])
    assert rc == 0
    cli_payload = json.loads(capsys.readouterr().out)
    assert cli_payload["colOffset"] == 40
    assert cli_payload["colLimit"] == 20
    assert cli_payload["totalCols"] == 65
    assert cli_payload["columns"] == cols[40:60]

    # readonly_worker (supports both camelCase and snake_case)
    w_res = _dispatch("tables_preview", {"file": str(csv_path), "colOffset": 40, "colLimit": 15})
    assert w_res["colOffset"] == 40
    assert w_res["colLimit"] == 15
    assert w_res["totalCols"] == 65
    assert w_res["columns"] == cols[40:55]
