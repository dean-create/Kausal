"""CSV/TSV 向量化快路径对抗性差分测试、Hypothesis 模糊测试与 100k×8 基准验证。"""
from __future__ import annotations

import builtins
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

from killstata_econometrics_engine import tables
from killstata_econometrics_engine.errors import EngineError

try:
    from hypothesis import HealthCheck, given, settings, strategies as st

    HAS_HYPOTHESIS = True
except ImportError:
    HAS_HYPOTHESIS = False


def _compare_fast_vs_classic(
    tc: unittest.TestCase,
    path: Path,
    *,
    expect_fast_hit: bool | None = None,
    **read_kwargs,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """分别在快路径与经典路径下读取同一 CSV/TSV，逐单元格、逐 dtype、逐回执字段与 row_id 对账。"""
    read_kwargs.setdefault("cache", False)
    read_kwargs.setdefault("verbose", False)

    # 1. 经典路径（通过抬高阈值禁用快路径，同时确保 _load/_decode 为原函数）
    with patch.object(tables, "_CSV_FAST_MIN_BYTES", 10**12):
        df_classic = tables.read_table(path, **read_kwargs)

    # 2. 快路径（阈值设为 0 强制对任意小表尝试快路径）
    with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
        df_fast = tables.read_table(path, **read_kwargs)

    if expect_fast_hit is not None:
        from killstata_econometrics_engine import tables_csv_fast

        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
            with patch.object(
                tables_csv_fast, "try_read_csv_fast", wraps=tables_csv_fast.try_read_csv_fast
            ) as spy_fast:
                tables.read_table(path, **read_kwargs)
                tc.assertEqual(spy_fast.call_count, 1)
                # 若预期命中快路径，确认经典 _read_delimited 未被调用
                if expect_fast_hit:
                    with patch.object(tables, "_read_delimited", side_effect=AssertionError("should not hit classic")):
                        tables.read_table(path, **read_kwargs)

    # 逐列、逐 dtype、逐精确值（含 -0.0 / ±inf / pd.NA）断言等价
    pd.testing.assert_frame_equal(df_fast, df_classic, check_exact=True, check_dtype=True)
    # 核对 Float64 列的 -0.0 符号位一致
    for col in df_classic.columns:
        if str(df_classic[col].dtype) == "Float64":
            c_arr = df_classic[col].to_numpy(dtype=np.float64, na_value=np.nan)
            f_arr = df_fast[col].to_numpy(dtype=np.float64, na_value=np.nan)
            finite = np.isfinite(c_arr)
            np.testing.assert_array_equal(np.signbit(f_arr[finite]), np.signbit(c_arr[finite]))

    tc.assertEqual(df_fast.attrs["read_receipt"], df_classic.attrs["read_receipt"])
    return df_fast, df_classic


class TestTablesCsvFastDifferential(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.addCleanup(self._td.cleanup)
        self.root = Path(self._td.name)
        self.inputs = self.root / "inputs"
        self.outputs = self.root / "outputs"
        self.inputs.mkdir()
        self.outputs.mkdir()
        self._prev_cwd = Path.cwd()
        os.chdir(self.outputs)
        self.addCleanup(os.chdir, self._prev_cwd)

    def _write(self, name: str, data: bytes | str) -> Path:
        p = self.inputs / name
        if isinstance(data, str):
            p.write_text(data, encoding="utf-8")
        else:
            p.write_bytes(data)
        return p

    # ---- 40+ 对抗性差分用例 ----
    def test_adversarial_differential_matrix(self) -> None:
        cases: list[tuple[str, str, bytes, dict, bool]] = [
            # 1-8: 编码与 BOM 语义
            ("01_ascii_auto_utf8sig", "c01.csv", b"id,val\n1,10.5\n2,20.25\n", {}, True),
            ("02_utf8_bom_auto", "c02.csv", "id,城市\n1,北京\n2,上海\n".encode("utf-8-sig"), {}, True),
            ("03_utf8_bom_explicit_utf8_fallback", "c03.csv", "id,城市\n1,北京\n2,上海\n".encode("utf-8-sig"), {"encoding": "utf-8"}, False),
            ("04_utf8_double_bom_fallback", "c04.csv", b"\xef\xbb\xbf\xef\xbb\xbfa,b\n1,2\n", {}, False),
            ("05_gb18030_auto", "c05.csv", "id,地区,金额\n1,北京,100\n2,上海,200\n".encode("gb18030"), {}, True),
            ("06_gbk_explicit", "c06.csv", "id,地区\n1,广州\n2,深圳\n".encode("gbk"), {"encoding": "gbk"}, True),
            ("07_big5_auto", "c07.csv", "id,城市\n1,台北\n2,高雄\n".encode("big5"), {}, True),
            ("08_latin1_fallback_auto", "c08.csv", b"id,name\n1,\xff\n2,ok\n", {}, True),
            ("09_latin1_alias_explicit", "c09.csv", b"id,name\n1,caf\xe9\n", {"encoding": "latin1"}, True),
            ("10_utf16le_bom_auto", "c10.csv", "id,城市\n1,北京\n2,上海\n".encode("utf-16"), {}, True),
            ("11_utf16be_bom_auto", "c11.csv", b"\xfe\xff" + "id,城市\n1,北京\n2,上海\n".encode("utf-16be"), {}, True),
            ("12_utf16le_explicit_bom", "c12.csv", "\ufeffid,x\n1,2\n".encode("utf-16le"), {"encoding": "utf-16le"}, True),
            # 13-19: 前导零与十六进制守卫
            ("13_leading_zero_pure", "c13.csv", b"code,x\n00123,1\n00456,2\n00,3\n", {}, True),
            ("14_csmar_mixed_stkcd", "c14.csv", b"stkcd,x\n000001,10\n600000,20\n000002,30\n300001,40\n", {}, True),
            ("15_leading_zero_decimal_is_float", "c15.csv", b"x\n00.5\n01.25\n", {}, True),
            ("16_negative_zero_padded_is_int", "c16.csv", b"x\n-01\n-00\n-0\n0\n", {}, True),
            ("17_unicode_leading_zero", "c17.csv", "code\n0٠\n01\n".encode("utf-8"), {}, True),
            ("18_hex_0x10_rejected", "c18.csv", b"code\n0x10\n0XFF\n0x0\n", {}, True),
            ("19_hex_mixed_with_int", "c19.csv", b"code\n0x10\n42\n0X1A\n7\n", {}, True),
            # 20-31: 精度保护与极端数值
            ("20_int64_bounds_and_2p53", "c20.csv", f"id\n{2**53}\n{2**53 + 1}\n{-(2**63)}\n{2**63 - 1}\nNA\n".encode(), {}, True),
            ("21_int_dot_zero_and_sci_exact", "c21.csv", b"id\n9007199254740993\n9007199254740993.0\n9.007199254740993e15\n9007199254740994\nNA\n", {}, True),
            ("22_2p53_plus1_mixed_float_prec_loss", "c22.csv", b"id\n9007199254740993\n0.5\nNA\n", {}, True),
            ("23_2p53_plus1_mixed_text_prec_loss", "c23.csv", b"id\n9007199254740993\nnot-a-number\nNA\n", {}, True),
            ("24_4503599627370496_half_prec_loss", "c24.csv", b"id\n4503599627370496\n4503599627370496.5\nNA\n", {}, True),
            ("25_1_plus_1e_neg18_prec_loss", "c25.csv", b"x\n1.000000000000000001\n0.5\n", {}, True),
            ("26_int_out_of_int64", "c26.csv", b"id\n9223372036854775808\n-9223372036854775809\n", {}, True),
            ("27_310_digit_int_out_of_int64", "c27.csv", ("id\n1" + "0" * 309 + "\n2\n").encode(), {}, True),
            ("28_float64_underflow_1e_neg400", "c28.csv", b"x\n1e-400\n0.5\n", {}, True),
            ("29_float64_underflow_1e_neg1e8", "c29.csv", b"x\n1e-100000000\n2\n", {}, True),
            ("30_sci_overflow_stays_inf", "c30.csv", b"huge\n1e100000000\n-1e309\n2\n", {}, True),
            ("31_exact_large_int_in_float_col", "c31.csv", b"id\n10000000000000000\n0.5\n", {}, True),
            ("32_neg_zero_and_plus_int", "c32.csv", b"a,b\n-0.0,+5\n0.5,1.0\n", {}, True),
            # 33-38: 特殊词、千分位与空格统计顺序
            ("33_inf_nan_bool_underscore_tokens", "c33.csv", b"a,b,c\nInf,True,1_000\n-inf,False,2_000\nInfinity,NaN,nan\n", {}, True),
            ("34_thousands_comma_and_fullwidth", "c34.csv", 'a,b\n"1,234",1，234.5\n"2,345",2，345.25\n'.encode("utf-8"), {}, True),
            ("35_space_thousands_clean_int", "c35.csv", b"x\n1 000\n2 000\n", {}, True),
            ("36_space_thousands_prec_warning_order", "c36.csv", b"x\n1 000\n9007199254740993\n0.5\n", {}, True),
            ("37_mixed_text_and_noncanon_num", "c37.csv", b'x\n"1,234"\n+5\n1.0\nabc\nxyz\n', {}, True),
            ("38_mixed_text_and_canon_num_unparsed_order", "c38.csv", b"x\n10\nz\na\nz\nb\nc\nd\ne\nf\n", {}, True),
            # 39-50: 结构、空行、不规则行、表头、引号、自定义参数
            ("39_internal_and_trailing_empty_rows", "c39.csv", b"a,b\n1,2\n\n,\n3,4\n\n\n", {}, True),
            ("40_trailing_empty_cols_trimmed", "c40.csv", b"a,b,,\n1,2,,\n3,4,,\n", {}, True),
            ("41_ragged_short_and_wide_rows", "c41.csv", b"a,b\n1\n2,3,4\n5,6\n", {}, False),
            ("42_duplicate_and_empty_headers", "c42.csv", b"a,,a, \n1,2,3,4\n", {}, True),
            ("43_colliding_duplicate_headers", "c43.csv", b"x,x,x_2\n1,2,3\n", {}, False),
            ("44_crlf_and_quoted_newlines", "c44.csv", b'id,note\r\n1,"a\r\nb"\r\n\r\nNA,NA\r\n" "," "\r\n2,"c\nd"\r\n', {}, True),
            ("45_header_only_and_all_empty_body", "c45.csv", b"a,b\n\n\n", {}, True),
            ("46_empty_file_0bytes", "c46.csv", b"", {}, False),
            ("47_empty_na_markers_whitespace_kept", "c47.csv", b'a,b\n"   ",1\n,2\n', {"na_markers": []}, True),
            ("48_multiword_na_markers_inner_ws", "c48.csv", b"a,b\nnot available,1\nnot available,2\n", {"na_markers": ["not available"]}, True),
            ("49_text_columns_and_combine_mode", "c49.csv", "a,b,c\n 1 ,北  京,NA\n 2 ,上 海,\n".encode("utf-8"), {"text_columns": ["a", "b"], "names_mode": "combine"}, True),
            ("50_tsv_and_semicolon_csv", "c50.tsv", b"id\tx\ty\n1\t001\t1.5\n2\t002\t2.5\n", {}, True),
            ("51_semicolon_delim", "c51.csv", b"id;x;y\n1;10;1.5\n2;20;2.5\n", {}, True),
            ("52_unicode_whitespace_trim_and_inner", "c52.csv", "s\n\u3000北\u3000京\u3000\n\u00a0上\u00a0海\u00a0\n".encode("utf-8"), {}, True),
        ]
        self.assertGreaterEqual(len(cases), 45)

        for label, fname, raw, kwargs, expect_fast in cases:
            with self.subTest(case=label):
                p = self._write(fname, raw)
                _compare_fast_vs_classic(self, p, expect_fast_hit=expect_fast, **kwargs)
                # 同时校验带 row_id_column 的 row:v2 哈希完全一致
                _compare_fast_vs_classic(self, p, row_id_column="_ks_rid", **kwargs)

    def test_ascii_prefix_then_gb18030_after_80kb_falls_back_cleanly(self) -> None:
        # 前 90 KiB 全 ASCII，后段出现 GB18030 中文 -> 快路径读 UTF-8-SIG 失败并静默回退经典 _load
        prefix = b"id,city\n" + (b"1,beijing_padding_0123456789\n" * 3500)
        self.assertGreater(len(prefix), 81920)
        raw = prefix + "2,北京\n".encode("gb18030")
        p = self._write("late_gb18030.csv", raw)
        df_fast, _ = _compare_fast_vs_classic(self, p, expect_fast_hit=False)
        self.assertEqual(df_fast.attrs["read_receipt"]["encoding"], "gb18030")
        self.assertEqual(df_fast["city"].iloc[-1], "北京")

    def test_explicit_encoding_error_in_prefix_and_after_80kb(self) -> None:
        p_head = self._write("bad_head.csv", b"a,b\n1,\xff\n")
        p_tail = self._write("bad_tail.csv", b"a,b\n" + (b"1,234567890123456789\n" * 4500) + b"2,\xff\n")
        for p in (p_head, p_tail):
            with self.subTest(file=p.name):
                with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
                    with self.assertRaises(EngineError) as err_fast:
                        tables.read_table(p, encoding="utf-8", cache=False, verbose=False)
                with patch.object(tables, "_CSV_FAST_MIN_BYTES", 10**12):
                    with self.assertRaises(EngineError) as err_classic:
                        tables.read_table(p, encoding="utf-8", cache=False, verbose=False)
                self.assertEqual(err_fast.exception.code, "DATA_ENCODING_ERROR")
                self.assertEqual(err_fast.exception.code, err_classic.exception.code)
                self.assertEqual(err_fast.exception.details.get("field"), "encoding")

    def test_text_column_missing_and_text_column_indexes_errors_match_classic(self) -> None:
        p = self._write("cols.csv", b"a,b\n1,2\n")
        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
            with self.assertRaises(EngineError) as e1:
                tables.read_table(p, text_columns=["nope"], cache=False, verbose=False)
        self.assertEqual(e1.exception.code, "DATA_COLUMN_MISSING")
        self.assertEqual(e1.exception.details.get("field"), "textColumns")

        meta_dir = self.inputs / ".ks-meta"
        meta_dir.mkdir(exist_ok=True)
        (meta_dir / "cols.csv.read.json").write_text('{"textColumnIndexes": [5]}', encoding="utf-8")
        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
            with self.assertRaises(EngineError) as e2:
                tables.read_table(p, cache=False, verbose=False)
        self.assertEqual(e2.exception.code, "DATA_COLUMN_MISSING")
        self.assertEqual(e2.exception.details.get("field"), "textColumnIndexes")

    def test_monkeypatch_guards_bypass_fast_path(self) -> None:
        # 大于 16 KiB 的 CSV，一旦 patch tables._load 或 tables._decode，必须自动绕过快路径
        p = self._write("big_guard.csv", b"a,b\n" + (b"1,234567890123456789\n" * 1000))
        self.assertGreater(p.stat().st_size, tables._CSV_FAST_MIN_BYTES)

        with patch.object(tables, "_load", wraps=tables._load) as spy_load:
            df1 = tables.read_table(p, cache=False, verbose=False)
        self.assertEqual(spy_load.call_count, 1)
        self.assertEqual(len(df1), 1000)

        with patch.object(tables, "_decode", wraps=tables._decode) as spy_decode:
            df2 = tables.read_table(p, cache=False, verbose=False)
        self.assertEqual(spy_decode.call_count, 1)
        pd.testing.assert_frame_equal(df1, df2, check_exact=True, check_dtype=True)

    def test_pyarrow_import_error_falls_back_gracefully(self) -> None:
        p = self._write("no_pa.csv", b"a,b\n1,2\n3,4\n")
        orig_import = builtins.__import__

        def _block_pyarrow(name, *args, **kwargs):
            if name == "pyarrow" or name.startswith("pyarrow."):
                raise ImportError("simulated missing pyarrow")
            return orig_import(name, *args, **kwargs)

        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
            with patch.object(builtins, "__import__", side_effect=_block_pyarrow):
                df = tables.read_table(p, cache=False, verbose=False)
        self.assertEqual(df["a"].tolist(), [1, 3])
        self.assertEqual(df["b"].tolist(), [2, 4])

    def test_parquet_cache_roundtrip_identical_between_fast_and_classic(self) -> None:
        p = self._write("cache_rt.csv", "stkcd,x,y,city\n000001,1,1.5,北京\n600000,2,NA,上海\n".encode("utf-8"))
        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
            cold = tables.read_table(p, cache=True, verbose=False)
            hot = tables.read_table(p, cache=True, verbose=False)
        self.assertFalse(cold.attrs["read_receipt"]["fromCache"])
        self.assertTrue(hot.attrs["read_receipt"]["fromCache"])
        pd.testing.assert_frame_equal(cold, hot, check_exact=True, check_dtype=True)
        c_rec = {k: v for k, v in cold.attrs["read_receipt"].items() if k != "fromCache"}
        h_rec = {k: v for k, v in hot.attrs["read_receipt"].items() if k != "fromCache"}
        self.assertEqual(c_rec, h_rec)

    def test_top_level_lazy_import_hygiene(self) -> None:
        src_root = str(Path(__file__).resolve().parents[1] / "src")
        code = (
            "import sys\n"
            "import killstata_econometrics_engine.tables\n"
            "import killstata_econometrics_engine.tables_csv_fast\n"
            "heavy = [m for m in ('pandas', 'numpy', 'pyarrow', 'duckdb') if m in sys.modules]\n"
            "assert not heavy, f'unexpected heavy imports: {heavy}'\n"
        )
        proc = subprocess.run(
            [sys.executable, "-c", code],
            env={**os.environ, "PYTHONPATH": src_root},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)

    def test_randomized_differential_fuzz(self) -> None:
        rng = np.random.default_rng(20260420)
        tokens_pool = [
            "", " ", "  ", "NA", "—", "0", "-0", "+5", "42", "-99", "00", "00123",
            "0x10", "0XFF", "1.5", "-0.0", "1.0", "9007199254740993", "4503599627370496.5",
            "1e-400", "1e309", "Inf", "NaN", "True", "北京", "北  京", '"1,234"', '"a\nb"',
            " 10 ", "abc",
        ]
        for trial in range(60):
            ncols = int(rng.integers(1, 6))
            nrows = int(rng.integers(0, 20))
            delim = str(rng.choice([",", ";", "\t"]))
            ext = ".tsv" if delim == "\t" else ".csv"
            # 每列随机选择分布（纯整数、纯浮点、前导零、混合、随机）
            col_modes = [int(rng.integers(0, 5)) for _ in range(ncols)]
            lines = [delim.join(f"c{j}" for j in range(ncols))]
            for _ in range(nrows):
                if rng.random() < 0.12:
                    lines.append("")
                    continue
                row = []
                for m in col_modes:
                    if m == 0:
                        row.append(str(rng.choice(["", "NA", "0", "1", "-5", "100", " 7 "])))
                    elif m == 1:
                        row.append(str(rng.choice(["", "NA", "0.5", "-0.0", "1.25", "10.0"])))
                    elif m == 2:
                        row.append(str(rng.choice(["", "NA", "000001", "000002", "600000"])))
                    elif m == 3:
                        row.append(str(rng.choice(["北京", "上海", "北  京", "", "NA"])))
                    else:
                        tok = str(rng.choice(tokens_pool))
                        if delim in tok and not tok.startswith('"'):
                            tok = f'"{tok}"'
                        row.append(tok)
                lines.append(delim.join(row))
            if rng.random() < 0.3:
                lines.append("")
            nl = "\r\n" if rng.random() < 0.3 else "\n"
            p = self._write(f"fuzz_{trial}{ext}", (nl.join(lines) + nl).encode("utf-8"))
            with self.subTest(trial=trial):
                _compare_fast_vs_classic(self, p)

    @unittest.skipUnless(HAS_HYPOTHESIS, "hypothesis not installed")
    def test_hypothesis_differential_property(self) -> None:
        cell_st = st.sampled_from([
            "", " ", "NA", "-", "0", "-0", "+3", "12", "-7", "001", "000001", "600000",
            "0x10", "1.5", "-0.0", "1.0", "9007199254740993", "1e-400", "1e309",
            "Inf", "NaN", "True", "北京", "北 京", "abc",
        ])

        @settings(max_examples=50, deadline=None, suppress_health_check=[HealthCheck.too_slow])
        @given(
            ncols=st.integers(min_value=1, max_value=4),
            rows=st.lists(st.lists(cell_st, min_size=1, max_size=4), min_size=0, max_size=12),
            enc=st.sampled_from(["utf-8", "utf-8-sig", "gb18030"]),
            crlf=st.booleans(),
        )
        def _prop(ncols: int, rows: list[list[str]], enc: str, crlf: bool) -> None:
            nl = "\r\n" if crlf else "\n"
            header = ",".join(f"col{i}" for i in range(ncols))
            body_lines = [",".join((r + [""] * ncols)[:ncols]) for r in rows]
            text = nl.join([header, *body_lines]) + nl
            p = self.inputs / "hyp.csv"
            p.write_bytes(text.encode(enc))
            _compare_fast_vs_classic(self, p)

        _prop()

    def test_benchmark_100k_x_8_speedup_and_exact_equivalence(self) -> None:
        n = 100_000
        rng = np.random.default_rng(42)
        stk = np.where(rng.random(n) < 0.5, "000001", "600000")
        years = rng.integers(2010, 2025, size=n)
        firm_id = rng.integers(1, 5000, size=n)
        ind = rng.integers(1, 30, size=n)
        y = np.round(rng.normal(10.0, 2.5, size=n), 4)
        x1 = np.round(rng.normal(0.0, 1.0, size=n), 4)
        x2 = np.round(rng.uniform(0.0, 100.0, size=n), 4)
        cities = rng.choice(["北京", "上海", "深圳", "广州", "杭州"], size=n)

        src_df = pd.DataFrame({
            "stkcd": stk,
            "year": years,
            "firm_id": firm_id,
            "ind": ind,
            "y": y,
            "x1": x1,
            "x2": x2,
            "city": cities,
        })
        p = self.inputs / "bench_100k_x_8.csv"
        src_df.to_csv(p, index=False, encoding="utf-8")

        # 经典路径真实墙钟计时（不开 tracemalloc，避免放大单测耗时并保持墙钟基准真实）
        t0 = time.perf_counter()
        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 10**12):
            df_classic = tables.read_table(p, cache=False, verbose=False)
        t_classic = time.perf_counter() - t0

        # 快路径真实墙钟计时
        t0 = time.perf_counter()
        df_fast = tables.read_table(p, cache=False, verbose=False)
        t_fast = time.perf_counter() - t0

        pd.testing.assert_frame_equal(df_fast, df_classic, check_exact=True, check_dtype=True)
        self.assertEqual(df_fast.attrs["read_receipt"], df_classic.attrs["read_receipt"])

        speedup = t_classic / max(t_fast, 1e-9)
        print(f"\n[CSV Fast Bench 100k×8] classic={t_classic:.3f}s -> fast={t_fast:.3f}s | speedup={speedup:.1f}x")
        # 保守断言至少 4x 提速（实测通常 15-20x，放宽下界避免 CI 负载抖动误报）
        self.assertGreater(speedup, 4.0)

    def test_explicit_utf16_without_bom_falls_back_cleanly(self) -> None:
        # 显式 encoding="utf-16" 读取无 BOM UTF-16LE 时，快路径不得泄漏裸 UnicodeError，必须静默回退经典路径
        p = self.inputs / "utf16_no_bom.csv"
        p.write_bytes(("a,b\n" + "1,2\n" * 4096).encode("utf-16le"))
        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 0):
            df_fast = tables.read_table(p, encoding="utf-16", cache=False, verbose=False)
        with patch.object(tables, "_CSV_FAST_MIN_BYTES", 10**12):
            df_classic = tables.read_table(p, encoding="utf-16", cache=False, verbose=False)
        pd.testing.assert_frame_equal(df_fast, df_classic, check_exact=True, check_dtype=True)
        self.assertEqual(df_fast.attrs["read_receipt"], df_classic.attrs["read_receipt"])


if __name__ == "__main__":
    unittest.main()
